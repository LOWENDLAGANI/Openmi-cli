export * as ConfigCompat from "./compat.js"

import { ClaudeCompat } from "@opencode/util/claude-compat"
import { isRecord } from "@opencode/util/record"
import type { Diagnostic, Result } from "./normalize.js"
import { ConfigNormalize } from "./normalize.js"

export const toolAction = ClaudeCompat.toolAction

/** Converts `.openmi/settings.json` (Claude-style allow/ask/deny rules) into native config. */
export function normalizeSettings(input: unknown): Result {
  if (!isRecord(input))
    return {
      type: "rejected",
      diagnostics: [{ kind: "invalid", path: ["$"], message: "rejected settings because its root is not an object" }],
    }
  const diagnostics: Diagnostic[] = []
  const encoded: Record<string, unknown> = {}
  if (Object.hasOwn(input, "permissions")) {
    const value = input.permissions
    if (Array.isArray(value)) {
      encoded.permissions = value
    } else if (isRecord(value)) {
      const parsed = ClaudeCompat.parsePermissionMap(value)
      encoded.permissions = parsed.rules
      for (const issue of parsed.issues) {
        diagnostics.push({ kind: "invalid", path: [...issue.path], message: issue.message })
      }
    } else {
      diagnostics.push({ kind: "invalid", path: ["permissions"], message: "skipped malformed permissions" })
    }
  }
  const normalized = ConfigNormalize.normalize(encoded)
  if (normalized.type === "rejected")
    return { type: "rejected", diagnostics: [...diagnostics, ...normalized.diagnostics] }
  return { type: "normalized", encoded: normalized.encoded, diagnostics: [...diagnostics, ...normalized.diagnostics] }
}

/** Converts `.openmi/mcp.json` / `.mcp.json` (`mcpServers`) or native MCP config into native config. */
export function normalizeMcp(input: unknown): Result {
  if (!isRecord(input))
    return {
      type: "rejected",
      diagnostics: [{ kind: "invalid", path: ["$"], message: "rejected MCP config because its root is not an object" }],
    }
  const diagnostics: Diagnostic[] = []
  if (isRecord(input.mcpServers)) {
    const servers: Record<string, unknown> = {}
    for (const [name, raw] of Object.entries(input.mcpServers)) {
      const server = convertServer(raw)
      if (!server) {
        diagnostics.push({
          kind: "invalid",
          path: ["mcpServers", name],
          message: "skipped malformed MCP server",
        })
        continue
      }
      servers[name] = server
    }
    const normalized = ConfigNormalize.normalize({ mcp: { servers } })
    if (normalized.type === "rejected")
      return { type: "rejected", diagnostics: [...diagnostics, ...normalized.diagnostics] }
    return { type: "normalized", encoded: normalized.encoded, diagnostics: [...diagnostics, ...normalized.diagnostics] }
  }
  if (isRecord(input.servers) && !isRecord(input.mcp)) return normalizeMcp({ mcpServers: input.servers })
  return ConfigNormalize.normalize(input)
}

function stringRecord(value: unknown) {
  if (!isRecord(value)) return undefined
  if (Object.values(value).some((item) => typeof item !== "string")) return undefined
  return value as Record<string, string>
}

function convertServer(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const type = typeof raw.type === "string" ? raw.type.toLowerCase() : undefined
  const url = typeof raw.url === "string" && raw.url.length ? raw.url : undefined
  const isRemote = url !== undefined || type === "http" || type === "sse" || type === "streamable-http"
  if (isRemote) {
    if (!url) return undefined
    const headers = raw.headers === undefined ? undefined : stringRecord(raw.headers)
    if (raw.headers !== undefined && !headers) return undefined
    return {
      type: "remote",
      url,
      ...(headers ? { headers } : {}),
      ...(typeof raw.disabled === "boolean" ? { disabled: raw.disabled } : {}),
      ...(typeof raw.codemode === "boolean" ? { codemode: raw.codemode } : {}),
    }
  }
  if (typeof raw.command !== "string" || !raw.command.length) return undefined
  const args =
    raw.args === undefined
      ? []
      : Array.isArray(raw.args) && raw.args.every((item) => typeof item === "string")
        ? raw.args
        : undefined
  if (!args) return undefined
  const environment = raw.env === undefined ? undefined : stringRecord(raw.env)
  if (raw.env !== undefined && !environment) return undefined
  if (raw.cwd !== undefined && typeof raw.cwd !== "string") return undefined
  return {
    type: "local",
    command: [raw.command, ...args],
    ...(raw.cwd !== undefined ? { cwd: raw.cwd } : {}),
    ...(environment ? { environment } : {}),
    ...(typeof raw.disabled === "boolean" ? { disabled: raw.disabled } : {}),
    ...(typeof raw.codemode === "boolean" ? { codemode: raw.codemode } : {}),
  }
}
