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

/**
 * LanguageModelV3 implementation for Openmi Cloud's `/functions/v1/chat` SSE proxy.
 *
 * The proxy only forwards `{ role, content }` messages and OpenAI-style function tools, so OpenCode's
 * tool calls and tool results are flattened into the same text protocol the old Openmi CLI used.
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

    let response: Response
    try {
      response = await OpenmiCloud.chat(request, signal)
    } catch (cause) {
      if (signal.aborted) throw cause
      if (cause instanceof OpenmiCloud.CloudError) throw cause
      throw new OpenmiCloud.CloudError(
        `Could not reach Openmi Cloud: ${cause instanceof Error ? cause.message : String(cause)}`,
        { code: "network", retryable: true },
      )
    }

    if (!response.ok) throw await httpError(response, url, request)

    void OpenmiCloud.trackModel(this.modelId, this.modelTier)

    const reader = response.body?.getReader()
    if (!reader) throw new Error("Openmi Cloud returned an empty response stream.")

    const decoder = new TextDecoder()
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: async (controller) => {
        let buffer = ""
        let textOpen = false
        let reasoningOpen = false
        let toolCalls = 0
        let sawToolCall = false
        let finishRaw: string | undefined
        let finished = false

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

        const processBlock = (block: string): boolean => {
          const data = block
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n")
            .trim()
          if (!data) return false
          if (data === "[DONE]") {
            finishRaw = sawToolCall ? "tool_calls" : "stop"
            return true
          }
          let chunk: Record<string, unknown>
          try {
            const parsed: unknown = JSON.parse(data)
            if (!parsed || typeof parsed !== "object") return false
            chunk = parsed as Record<string, unknown>
          } catch {
            return false
          }
          const type = typeof chunk.type === "string" ? chunk.type : ""
          switch (type) {
            case "text_delta": {
              const text = typeof chunk.text === "string" ? chunk.text : ""
              if (!text) return false
              openText()
              controller.enqueue({ type: "text-delta", id: TEXT_ID, delta: text })
              return false
            }
            case "thinking_delta": {
              const text = typeof chunk.text === "string" ? chunk.text : ""
              if (!text) return false
              openReasoning()
              controller.enqueue({ type: "reasoning-delta", id: REASONING_ID, delta: text })
              return false
            }
            case "tool_call": {
              closeFragments()
              const callID =
                typeof chunk.call_id === "string" && chunk.call_id ? chunk.call_id : `openmi_call_${toolCalls++}`
              const toolName = typeof chunk.tool_name === "string" ? chunk.tool_name : ""
              if (!toolName) return false
              const input = JSON.stringify(chunk.arguments ?? {})
              sawToolCall = true
              controller.enqueue({ type: "tool-call", toolCallId: callID, toolName, input })
              return false
            }
            case "done": {
              finishRaw =
                typeof chunk.finish_reason === "string" && chunk.finish_reason
                  ? chunk.finish_reason
                  : sawToolCall
                    ? "tool_calls"
                    : "stop"
              return true
            }
            case "error": {
              const message =
                typeof chunk.message === "string" && chunk.message
                  ? chunk.message
                  : "Openmi Cloud reported an unspecified error."
              throw new Error(message)
            }
            // failover, queue and queue_handoff are informational; keep reading the stream.
            default:
              return false
          }
        }

        try {
          controller.enqueue({ type: "stream-start", warnings: [] })
          while (!finished) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            while (!finished) {
              const match = /\r?\n\r?\n/.exec(buffer)
              if (!match || match.index === undefined) break
              const block = buffer.slice(0, match.index)
              buffer = buffer.slice(match.index + match[0].length)
              if (processBlock(block)) finished = true
            }
            if (finished) {
              await reader.cancel().catch(() => {})
              break
            }
          }
          if (!finished && buffer.trim()) processBlock(buffer)
          closeFragments()
          const raw = finishRaw ?? (sawToolCall ? "tool_calls" : "stop")
          controller.enqueue({
            type: "finish",
            finishReason: toFinishReason(raw),
            usage: emptyUsage(),
            providerMetadata: responseMetadata(response),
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
        return reader.cancel().catch(() => {})
      },
    })
    return { stream }
  }
}

function buildRequest(modelId: string, options: LanguageModelV3CallOptions): OpenmiCloud.ChatRequest {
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

function fitTools(tools: LanguageModelV3FunctionTool[]): OpenmiCloud.ChatTool[] {
  const mapped: OpenmiCloud.ChatTool[] = tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.inputSchema ?? { type: "object", properties: {} },
    },
  }))
  for (const limit of [500, 300, 180, 100, 60, 0]) {
    const candidate = mapped.map((tool) => ({
      type: "function" as const,
      function: {
        ...tool.function,
        description: (tool.function.description ?? "").slice(0, limit),
      },
    }))
    if (JSON.stringify(candidate).length <= MAX_TOOLS_BYTES) return candidate
  }
  return mapped
}

type PendingCall = { name: string; args: string }

function convertPrompt(prompt: LanguageModelV3Prompt): OpenmiCloud.ChatMessage[] {
  const messages: OpenmiCloud.ChatMessage[] = []
  const pending = new Map<string, PendingCall>()

  const toolResultMessage = (part: LanguageModelV3ToolResultPart): OpenmiCloud.ChatMessage => {
    const call = pending.get(part.toolCallId)
    pending.delete(part.toolCallId)
    const name = call?.name ?? part.toolName
    const args = call?.args ?? "{}"
    return { role: "tool", content: `[tool_call: ${name}(${args})]\n${toolResultText(part.output)}` }
  }

  for (const message of prompt) {
    if (message.role === "system") {
      messages.push({ role: "system", content: message.content })
      continue
    }
    if (message.role === "user") {
      messages.push({ role: "user", content: userContent(message.content) })
      continue
    }
    if (message.role === "assistant") {
      const texts: string[] = []
      for (const part of message.content) {
        if (part.type === "text") texts.push(part.text)
        else if (part.type === "tool-call") {
          pending.set(part.toolCallId, {
            name: part.toolName,
            args: typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {}),
          })
        }
      }
      if (texts.length > 0 && texts.join("").trim().length > 0) {
        messages.push({ role: "assistant", content: texts.join("\n") })
      }
      for (const part of message.content) {
        if (part.type === "tool-result") messages.push(toolResultMessage(part))
      }
      continue
    }
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") messages.push(toolResultMessage(part))
      }
    }
  }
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
        converted.push({
          type: "text",
          text: `[Attachment omitted: ${part.filename ?? part.mediaType} is not an inline image supported by Openmi Cloud]`,
        })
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
