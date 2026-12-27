export * as OpenmiLanguageModel from "./openmi-language-model.js"

import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3FinishReason,
  type LanguageModelV3FunctionTool,
  type LanguageModelV3Message,
  type LanguageModelV3Prompt,
  type LanguageModelV3StreamPart,
  type LanguageModelV3StreamResult,
  type LanguageModelV3ToolResultOutput,
  type LanguageModelV3ToolResultPart,
  type LanguageModelV3Usage,
} from "@ai-sdk/provider"
import { Provider } from "@opencode/schema/provider"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"

const TEXT_ID = "text"
const REASONING_ID = "reasoning"
const MAX_TOOLS_BYTES = 30_000
const MAX_QUEUE_HANDOFFS = 24

/**
 * LanguageModelV3 implementation for Openmi Cloud's `/functions/v1/chat` SSE proxy.
 *
 * Uses OpenAI-compatible `{ role, content, tool_calls }` / `{ role: "tool", tool_call_id, name, content }`
 * messages and OpenAI-style function tools, with queue handoff support for busy free-pool requests.
 */
export class Model implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = Provider.ID.openmi
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    readonly modelTier = "unknown",
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("Openmi Cloud models only support streaming")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const request = buildRequest(this.modelId, options)
    const url = `${OpenmiCloud.apiBaseUrl()}/functions/v1/chat`

    let currentResponse = await openChatStream(request, url, signal)
    void OpenmiCloud.trackModel(this.modelId, this.modelTier)

    let activeReader = currentResponse.body?.getReader()
    if (!activeReader) throw new Error("Openmi Cloud returned an empty response stream.")

    const decoder = new TextDecoder()
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: async (controller) => {
        let textOpen = false
        let reasoningOpen = false
        let toolCalls = 0
        let emittedText = false
        let sawToolCall = false
        let sawDone = false
        let finishRaw: string | undefined
        let usage: LanguageModelV3Usage = emptyUsage()
        let queueTicket: string | undefined
        let handoffCount = 0
        const seenCallIDs = new Set<string>()

        const openText = () => {
          if (textOpen) return
          textOpen = true
          controller.enqueue({ type: "text-start", id: TEXT_ID })
        }
        const closeText = () => {
          if (!textOpen) return
          textOpen = false
          controller.enqueue({ type: "text-end", id: TEXT_ID })
        }
        const openReasoning = () => {
          if (reasoningOpen) return
          reasoningOpen = true
          controller.enqueue({ type: "reasoning-start", id: REASONING_ID })
        }
        const closeReasoning = () => {
          if (!reasoningOpen) return
          reasoningOpen = false
          controller.enqueue({ type: "reasoning-end", id: REASONING_ID })
        }
        const closeFragments = () => {
          closeText()
          closeReasoning()
        }

        type BlockAction = { kind: "continue" } | { kind: "done" } | { kind: "handoff"; retryAfterSec: number }

        const processBlock = (block: string): BlockAction => {
          const data = block
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n")
            .trim()
          if (!data) return { kind: "continue" }
          if (data === "[DONE]") {
            sawDone = true
            finishRaw = sawToolCall ? "tool_calls" : "stop"
            return { kind: "done" }
          }
          let chunk: Record<string, unknown>
          try {
            const parsed: unknown = JSON.parse(data)
            if (!parsed || typeof parsed !== "object") return { kind: "continue" }
            chunk = parsed as Record<string, unknown>
          } catch {
            return { kind: "continue" }
          }
          const type = typeof chunk.type === "string" ? chunk.type : ""
          switch (type) {
            case "text_delta": {
              const text = typeof chunk.text === "string" ? chunk.text : ""
              if (!text) return { kind: "continue" }
              emittedText = true
              openText()
              controller.enqueue({ type: "text-delta", id: TEXT_ID, delta: text })
              return { kind: "continue" }
            }
            case "thinking_delta": {
              const text = typeof chunk.text === "string" ? chunk.text : ""
              if (!text) return { kind: "continue" }
              openReasoning()
              controller.enqueue({ type: "reasoning-delta", id: REASONING_ID, delta: text })
              return { kind: "continue" }
            }
            case "queue": {
              if (typeof chunk.ticket_id === "string" && chunk.ticket_id.trim()) {
                queueTicket = chunk.ticket_id.trim()
              }
              return { kind: "continue" }
            }
            case "queue_handoff": {
              if (typeof chunk.ticket_id === "string" && chunk.ticket_id.trim()) {
                queueTicket = chunk.ticket_id.trim()
              }
              const retryRaw = typeof chunk.retry_after === "number" ? chunk.retry_after : Number(chunk.retry_after)
              const retryAfterSec = Number.isFinite(retryRaw) ? Math.min(5, Math.max(1, retryRaw)) : 2
              return { kind: "handoff", retryAfterSec }
            }
            case "tool_call": {
              closeFragments()
              const rawCallID =
                (typeof chunk.call_id === "string" && chunk.call_id.trim()) ||
                (typeof chunk.id === "string" && chunk.id.trim()) ||
                `openmi_call_${toolCalls++}`
              let callID = rawCallID
              while (seenCallIDs.has(callID)) {
                callID = `${rawCallID}_${toolCalls++}`
              }
              seenCallIDs.add(callID)
              const toolName =
                (typeof chunk.tool_name === "string" && chunk.tool_name.trim()) ||
                (typeof chunk.name === "string" && chunk.name.trim()) ||
                ""
              if (!toolName) return { kind: "continue" }
              const input = serializeToolArguments(chunk.arguments)
              sawToolCall = true
              controller.enqueue({ type: "tool-call", toolCallId: callID, toolName, input })
              return { kind: "continue" }
            }
            case "done": {
              sawDone = true
              usage = extractUsage(chunk)
              finishRaw =
                typeof chunk.finish_reason === "string" && chunk.finish_reason
                  ? chunk.finish_reason
                  : sawToolCall
                    ? "tool_calls"
                    : "stop"
              return { kind: "done" }
            }
            case "error": {
              const code = typeof chunk.code === "string" && chunk.code ? chunk.code : "stream_error"
              const message =
                typeof chunk.message === "string" && chunk.message
                  ? chunk.message
                  : "Openmi Cloud reported an unspecified error."
              const retryable = isTransientSseError(code, message)
              throw new APICallError({
                message,
                url,
                requestBodyValues: request,
                statusCode: retryable ? 503 : 500,
                responseBody: JSON.stringify({ error: { code, message } }),
                isRetryable: retryable,
              })
            }
            // failover is informational; keep reading the stream.
            default:
              return { kind: "continue" }
          }
        }

        try {
          controller.enqueue({ type: "stream-start", warnings: [] })
          while (!sawDone) {
            let buffer = ""
            let handoffSec: number | undefined
            let finished = false
            const reader = activeReader
            if (!reader) break

            while (!finished && handoffSec === undefined) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true })
              while (!finished && handoffSec === undefined) {
                const match = /\r?\n\r?\n/.exec(buffer)
                if (!match || match.index === undefined) break
                const block = buffer.slice(0, match.index)
                buffer = buffer.slice(match.index + match[0].length)
                const action = processBlock(block)
                if (action.kind === "done") finished = true
                else if (action.kind === "handoff") handoffSec = action.retryAfterSec
              }
              if (finished || handoffSec !== undefined) {
                await reader.cancel().catch(() => {})
                break
              }
            }

            if (!finished && handoffSec === undefined && buffer.trim()) {
              const action = processBlock(buffer)
              if (action.kind === "done") finished = true
              else if (action.kind === "handoff") handoffSec = action.retryAfterSec
            }

            if (handoffSec !== undefined) {
              if (handoffCount >= MAX_QUEUE_HANDOFFS) {
                throw new APICallError({
                  message: "Queue wait timed out during high traffic. Please try again.",
                  url,
                  requestBodyValues: request,
                  statusCode: 429,
                  responseBody: JSON.stringify({
                    error: { code: "queue_timeout", message: "Queue wait timed out during high traffic." },
                  }),
                  isRetryable: true,
                })
              }
              handoffCount++
              await sleepAbortable(handoffSec * 1000, signal)
              currentResponse = await openChatStream(request, url, signal, queueTicket)
              activeReader = currentResponse.body?.getReader()
              if (!activeReader) throw new Error("Openmi Cloud returned an empty response stream after queue handoff.")
              continue
            }

            break
          }

          if (!sawDone && !sawToolCall && !emittedText) {
            throw new APICallError({
              message: "Openmi Cloud closed the stream before finishing its response.",
              url,
              requestBodyValues: request,
              statusCode: 502,
              responseBody: JSON.stringify({
                error: {
                  code: "stream_truncated",
                  message: "Openmi Cloud closed the stream before finishing its response.",
                },
              }),
              isRetryable: true,
            })
          }

          closeFragments()
          const raw = finishRaw ?? (sawToolCall ? "tool_calls" : "stop")
          controller.enqueue({
            type: "finish",
            finishReason: toFinishReason(raw),
            usage,
            providerMetadata: responseMetadata(currentResponse),
          })
          controller.close()
        } catch (cause) {
          if (signal.aborted && cause instanceof Error && cause.name === "AbortError") {
            controller.close()
            return
          }
          try {
            controller.enqueue({ type: "error", error: cause instanceof Error ? cause : new Error(String(cause)) })
            controller.close()
          } catch {
            // The consumer already cancelled the stream.
          }
        }
      },
      cancel: () => {
        abort.abort()
        return activeReader?.cancel().catch(() => {}) ?? Promise.resolve()
      },
    })
    return { stream }
  }
}

async function openChatStream(
  request: OpenmiCloud.ChatRequest,
  url: string,
  signal: AbortSignal,
  queueTicket?: string,
): Promise<Response> {
  let response: Response
  try {
    response = await OpenmiCloud.chat(request, signal, queueTicket ? { queueTicket } : undefined)
  } catch (cause) {
    if (signal.aborted) throw cause
    if (cause instanceof OpenmiCloud.CloudError) {
      if (cause.status !== undefined) {
        throw new APICallError({
          message: cause.message,
          url,
          requestBodyValues: request,
          statusCode: cause.status,
          responseBody: JSON.stringify({ error: cause.code ?? "cloud_error", message: cause.message }),
          isRetryable: cause.retryable,
        })
      }
      if (cause.retryable) {
        throw new APICallError({
          message: cause.message,
          url,
          requestBodyValues: request,
          statusCode: 503,
          responseBody: JSON.stringify({ error: cause.code ?? "network", message: cause.message }),
          isRetryable: true,
        })
      }
      throw cause
    }
    const message = `Could not reach Openmi Cloud: ${cause instanceof Error ? cause.message : String(cause)}`
    throw new APICallError({
      message,
      url,
      requestBodyValues: request,
      statusCode: 503,
      responseBody: JSON.stringify({ error: "network", message }),
      isRetryable: true,
    })
  }
  if (!response.ok) throw await httpError(response, url, request)
  return response
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function isTransientSseError(code: string, message: string): boolean {
  const normCode = code.trim().toLowerCase()
  if (
    normCode === "502" ||
    normCode === "503" ||
    normCode === "504" ||
    normCode === "upstream_error" ||
    normCode === "upstream_timeout" ||
    normCode === "upstream_unreachable" ||
    normCode === "stream_truncated" ||
    normCode === "stream_error" ||
    normCode === "overloaded"
  ) {
    return true
  }
  const lower = message.toLowerCase()
  return (
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("stalled") ||
    lower.includes("closed the stream") ||
    lower.includes("edge time limit") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("overloaded") ||
    lower.includes("bad gateway") ||
    lower.includes("retry your request")
  )
}

function serializeToolArguments(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return "{}"
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return trimmed
    } catch {
      return trimmed
    }
    return JSON.stringify({ value: trimmed })
  }
  if (value && typeof value === "object") return JSON.stringify(value)
  return "{}"
}

function extractUsage(chunk: Record<string, unknown>): LanguageModelV3Usage {
  const usageObj =
    (chunk.usage && typeof chunk.usage === "object" ? (chunk.usage as Record<string, unknown>) : undefined) ??
    (chunk.metadata &&
    typeof chunk.metadata === "object" &&
    (chunk.metadata as Record<string, unknown>).usage &&
    typeof (chunk.metadata as Record<string, unknown>).usage === "object"
      ? ((chunk.metadata as Record<string, unknown>).usage as Record<string, unknown>)
      : undefined)
  const readNum = (key: string): number | undefined => {
    const fromUsage = usageObj?.[key]
    if (typeof fromUsage === "number" && Number.isFinite(fromUsage)) return fromUsage
    const fromChunk = chunk[key]
    if (typeof fromChunk === "number" && Number.isFinite(fromChunk)) return fromChunk
    return undefined
  }
  const inputTotal = readNum("prompt_tokens") ?? readNum("input_tokens")
  const outputTotal = readNum("completion_tokens") ?? readNum("output_tokens")
  return {
    inputTokens: { total: inputTotal, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: outputTotal, text: undefined, reasoning: undefined },
  }
}

export function buildRequest(modelId: string, options: LanguageModelV3CallOptions): OpenmiCloud.ChatRequest {
  const request: OpenmiCloud.ChatRequest = {
    model: modelId,
    stream: true,
    // Always send allowed_tools so the proxy does not inject its own system prompt or built-in tools.
    allowed_tools: [],
    messages: convertPrompt(options.prompt),
  }
  const tools = fitTools((options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function"))
  if (tools.length > 0) request.tools = tools
  const effort = reasoningEffort(options)
  if (effort) request.reasoning_effort = effort
  return request
}

function reasoningEffort(options: LanguageModelV3CallOptions): "low" | "medium" | "high" | undefined {
  const native = options.providerOptions?.[Provider.ID.openmi]
  if (!native || typeof native !== "object") return undefined
  const record = native as Record<string, unknown>
  const value = record.reasoningEffort ?? record.reasoning_effort ?? record.effort
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase()
  return normalized === "low" || normalized === "medium" || normalized === "high" ? normalized : undefined
}

export function fitTools(tools: LanguageModelV3FunctionTool[]): OpenmiCloud.ChatTool[] {
  const mapped: OpenmiCloud.ChatTool[] = tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.inputSchema ?? { type: "object", properties: {} },
    },
  }))
  let smallest = mapped
  for (const limit of [500, 300, 180, 100, 60, 0]) {
    const candidate = mapped.map((tool) => ({
      type: "function" as const,
      function: {
        ...tool.function,
        description: (tool.function.description ?? "").slice(0, limit),
      },
    }))
    smallest = candidate
    if (JSON.stringify(candidate).length <= MAX_TOOLS_BYTES) return candidate
  }
  return smallest
}

type PendingCall = { id: string; name: string }

export function convertPrompt(prompt: LanguageModelV3Prompt): OpenmiCloud.ChatMessage[] {
  const messages: OpenmiCloud.ChatMessage[] = []
  const pending = new Map<string, PendingCall>()
  let syntheticCallIndex = 0

  // Providers reject an assistant message with `tool_calls` that is not followed by matching `role: "tool"` replies.
  const flushUnansweredCalls = () => {
    for (const call of pending.values()) {
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: "[Tool call did not complete]",
      })
    }
    pending.clear()
  }

  const pushToolResult = (part: LanguageModelV3ToolResultPart) => {
    const call = pending.get(part.toolCallId)
    const content = toolResultText(part.output)
    if (call) {
      pending.delete(part.toolCallId)
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content,
      })
      return
    }
    // Orphaned tool result without a matching assistant tool_call (e.g. after history truncation/compaction).
    messages.push({
      role: "user",
      content: `[Tool result for ${part.toolName}]:\n${content}`,
    })
  }

  for (const message of prompt) {
    if (message.role === "system") {
      flushUnansweredCalls()
      messages.push({ role: "system", content: message.content })
      continue
    }
    if (message.role === "user") {
      flushUnansweredCalls()
      messages.push({ role: "user", content: userContent(message.content) })
      continue
    }
    if (message.role === "assistant") {
      flushUnansweredCalls()
      const texts: string[] = []
      const toolCalls: OpenmiCloud.ChatToolCall[] = []
      const inlineResults: LanguageModelV3ToolResultPart[] = []
      for (const part of message.content) {
        if (part.type === "text") {
          texts.push(part.text)
        } else if (part.type === "tool-call") {
          const id = part.toolCallId || `openmi_hist_call_${syntheticCallIndex++}`
          const args = serializeToolArguments(part.input)
          pending.set(id, { id, name: part.toolName })
          toolCalls.push({
            id,
            type: "function",
            function: { name: part.toolName, arguments: args },
          })
        } else if (part.type === "tool-result") {
          inlineResults.push(part)
        }
      }
      const joined = texts.join("\n")
      if (toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: joined.trim().length > 0 ? joined : null,
          tool_calls: toolCalls,
        })
      } else if (joined.trim().length > 0) {
        messages.push({ role: "assistant", content: joined })
      }
      for (const part of inlineResults) {
        pushToolResult(part)
      }
      continue
    }
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") pushToolResult(part)
      }
    }
  }
  flushUnansweredCalls()
  return messages
}

type UserMessage = Extract<LanguageModelV3Message, { role: "user" }>

function userContent(parts: UserMessage["content"]): OpenmiCloud.ChatMessage["content"] {
  const converted: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = []
  const texts: string[] = []
  let hasImage = false
  for (const part of parts) {
    if (part.type === "text") {
      texts.push(part.text)
      converted.push({ type: "text", text: part.text })
      continue
    }
    if (part.type === "file") {
      const url = imageDataUrl(part.mediaType, part.data)
      if (url) {
        hasImage = true
        converted.push({ type: "image_url", image_url: { url } })
      } else {
        const notice = `[Attachment omitted: ${part.filename ?? part.mediaType} is not an inline image supported by Openmi Cloud]`
        texts.push(notice)
        converted.push({ type: "text", text: notice })
      }
    }
  }
  if (!hasImage) return texts.join("\n")
  return converted
}

function imageDataUrl(mediaType: string, data: unknown): string | undefined {
  const mime = mediaType.split(";")[0]?.trim().toLowerCase() ?? ""
  if (!mime.startsWith("image/")) return undefined
  if (typeof data === "string") {
    if (data.startsWith("data:")) return data
    return `data:${mime};base64,${data}`
  }
  if (data instanceof URL) return data.href.startsWith("data:") ? data.href : undefined
  if (data instanceof Uint8Array) return `data:${mime};base64,${Buffer.from(data).toString("base64")}`
  return undefined
}

function toolResultText(output: LanguageModelV3ToolResultOutput): string {
  switch (output.type) {
    case "text":
    case "error-text":
      return output.value
    case "json":
    case "error-json":
      return JSON.stringify(output.value)
    case "execution-denied":
      return `Tool call denied${output.reason ? `: ${output.reason}` : ""}`
    default: {
      const value = (output as { value?: unknown }).value
      if (typeof value === "string") return value
      if (Array.isArray(value)) {
        return value
          .map((item) => {
            if (!item || typeof item !== "object") return ""
            const entry = item as Record<string, unknown>
            if (entry.type === "text" && typeof entry.text === "string") return entry.text
            if (entry.type === "image-data" || entry.type === "file-data") {
              return `[${String(entry.type)} ${String(entry.mediaType ?? "file")}]`
            }
            if (entry.type === "image-url" || entry.type === "file-url") return `[${String(entry.type)} ${String(entry.url ?? "")}]`
            return ""
          })
          .filter(Boolean)
          .join("\n")
      }
      return value === undefined ? "" : JSON.stringify(value)
    }
  }
}

function emptyUsage(): LanguageModelV3Usage {
  return {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  }
}

function toFinishReason(raw: string): LanguageModelV3FinishReason {
  const normalized = raw.trim().toLowerCase()
  if (normalized === "tool_calls" || normalized === "tool-calls" || normalized === "function_call") {
    return { unified: "tool-calls", raw }
  }
  if (normalized === "length" || normalized === "max_tokens") return { unified: "length", raw }
  if (normalized === "content_filter" || normalized === "content-filter") return { unified: "content-filter", raw }
  if (normalized === "error") return { unified: "error", raw }
  if (normalized === "stop" || normalized === "end_turn" || normalized === "") return { unified: "stop", raw }
  return { unified: "other", raw }
}

function responseMetadata(response: Response): Record<string, Record<string, string>> | undefined {
  const metadata: Record<string, string> = {}
  for (const header of [
    "x-openmi-plan",
    "x-openmi-credits-remaining",
    "x-openmi-wallet-credit",
    "x-openmi-active-model",
    "x-openmi-pass-expires-at",
  ]) {
    const value = response.headers.get(header)
    if (value) metadata[header.replace(/^x-openmi-/, "").replaceAll("-", "_")] = value
  }
  return Object.keys(metadata).length > 0 ? { openmi: metadata } : undefined
}

async function httpError(response: Response, url: string, request: OpenmiCloud.ChatRequest): Promise<APICallError> {
  const body = await response.text().catch(() => "")
  let parsed: Record<string, unknown> | undefined
  try {
    const decoded: unknown = JSON.parse(body)
    if (decoded && typeof decoded === "object") parsed = decoded as Record<string, unknown>
  } catch {
    parsed = undefined
  }
  const code = typeof parsed?.error === "string" ? parsed.error : typeof parsed?.code === "string" ? parsed.code : ""
  const providerMessage =
    typeof parsed?.message === "string" && parsed.message.trim()
      ? parsed.message.trim()
      : typeof parsed?.msg === "string" && parsed.msg.trim()
        ? parsed.msg.trim()
        : ""
  const status = response.status
  const message = friendlyHttpMessage(status, code, providerMessage)
  return new APICallError({
    message,
    url,
    requestBodyValues: request,
    statusCode: status,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    responseBody: body,
    ...(parsed === undefined ? {} : { data: parsed }),
    isRetryable: status === 429 || status >= 500,
  })
}

function friendlyHttpMessage(status: number, code: string, providerMessage: string): string {
  const upstream = code === "upstream_error" || code === "byok_upstream_error"
  if (status === 401) {
    if (upstream) {
      return `The AI provider returned an authentication error: ${providerMessage || "authentication failed"}.`
    }
    return "You are not signed in to Openmi or your session has expired. Run `openmi login` to sign in again."
  }
  if (status === 402) {
    if (upstream) {
      return `The AI provider returned a billing error: ${providerMessage || "payment required"}.`
    }
    return providerMessage || "You are out of Openmi credits. Top up or upgrade at https://www.openmi.space/pay."
  }
  if (status === 426 || code === "version_outdated") {
    const base =
      providerMessage ||
      "Your Openmi CLI version is outdated and no longer supported."
    return `${base} Run \`openmi upgrade\` or download the latest version at https://www.openmi.space/download.`
  }
  if (status === 403) {
    if (upstream) return `The AI provider rejected the request: ${providerMessage || "forbidden"}.`
    if (code === "plan_required") {
      return `${providerMessage || "This model or feature requires a paid Openmi plan."} Upgrade at https://www.openmi.space/pay.`
    }
    if (code === "account_banned" || code === "email_not_verified" || code === "data_consent_required") {
      return providerMessage || "Account action required before using Openmi."
    }
    return providerMessage || "Openmi Cloud denied the request."
  }
  if (providerMessage) return providerMessage
  if (status === 429) return "Openmi Cloud is rate limiting requests. Wait a moment and try again."
  if (status === 413) return "The request is too large for your Openmi plan. Run /compact or remove large attachments."
  return `Openmi Cloud request failed (HTTP ${status}).`
}
