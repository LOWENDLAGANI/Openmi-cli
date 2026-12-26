export * as ClaudeCompat from "./claude-compat.js"

import { isRecord } from "./record.js"

export const CLAUDE_HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PermissionRequest",
  "PreCompact",
  "Notification",
  "SubagentStop",
] as const

export type ClaudeHookEvent = (typeof CLAUDE_HOOK_EVENTS)[number]

export type ClaudeHookEntry = {
  readonly matcher?: string
  readonly command: string
  readonly timeout_ms?: number
}

export type ClaudePermissionRule = {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "ask" | "deny"
}

export type PermissionParseIssue = {
  readonly path: readonly string[]
  readonly message: string
}

const effectOrder = ["allow", "ask", "deny"] as const

const claudeToolActions: Record<string, string> = {
  Bash: "shell",
  Read: "read",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Glob: "glob",
  Grep: "grep",
  LS: "glob",
  Task: "subagent",
  Agent: "subagent",
  Skill: "skill",
  WebSearch: "websearch",
  WebFetch: "webfetch",
  TodoWrite: "todowrite",
  read_file: "read",
  edit_file: "edit",
  write_file: "edit",
  delete_file: "edit",
  move_file: "edit",
  list_dir: "glob",
  run_command: "shell",
}

const hookToolNames: Record<string, string> = {
  Bash: "run_command",
  Read: "read_file",
  Edit: "edit_file",
  MultiEdit: "edit_file",
  Write: "write_file",
  NotebookEdit: "edit_file",
  Glob: "glob",
  Grep: "grep",
  LS: "list_dir",
  Task: "spawn_agent",
  Agent: "spawn_agent",
  Skill: "skill",
  WebSearch: "websearch",
  WebFetch: "webfetch",
  TodoWrite: "todo_write",
}

const runtimeToolAliases: Record<string, readonly string[]> = {
  shell: ["shell", "run_command", "Bash", "bash"],
  read: ["read", "read_file", "Read"],
  edit: ["edit", "edit_file", "Edit", "MultiEdit", "NotebookEdit"],
  write: ["write", "write_file", "Write", "edit_file", "Edit"],
  patch: ["patch", "apply_patch", "edit_file", "Edit"],
  glob: ["glob", "list_dir", "Glob", "LS"],
  grep: ["grep", "Grep"],
  subagent: ["subagent", "spawn_agent", "Task", "Agent", "task"],
  skill: ["skill", "Skill"],
  websearch: ["websearch", "WebSearch"],
  webfetch: ["webfetch", "WebFetch"],
  todowrite: ["todowrite", "todo_write", "TodoWrite"],
}

/** Normalize v1/legacy permission action names onto native Openmi actions. */
export function normalizeAction(action: string): string {
  if (action === "write" || action === "patch" || action === "apply_patch") return "edit"
  if (action === "task") return "subagent"
  if (action === "bash") return "shell"
  if (action === "experimental_image_generate") return "generate_image"
  if (action === "experimental_video_generate") return "generate_video"
  return action
}

/** Translate a Claude Code permission tool name to the matching Openmi action. */
export function toolAction(name: string): string {
  if (name.startsWith("mcp__")) {
    const parts = name.slice("mcp__".length).split("__")
    if (parts.length >= 2) {
      const server = parts
        .slice(0, -1)
        .join("_")
        .replace(/[^a-zA-Z0-9_-]/g, "_")
      const tool = parts.at(-1)!.replace(/[^a-zA-Z0-9_-]/g, "_")
      return `${server}_${tool}`
    }
  }
  const mapped = claudeToolActions[name]
  if (mapped) return mapped
  return normalizeAction(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase())
}

/** Parse one Claude-style permission rule such as `Bash(npm run test:*)` or `Read`. */
export function parsePermissionRule(
  pattern: string,
  effect: "allow" | "ask" | "deny",
): ClaudePermissionRule | undefined {
  const match = /^\s*([A-Za-z_][\w.-]*)(?:\((.*)\))?\s*$/.exec(pattern)
  if (!match) return undefined
  const tool = match[1]!
  const specifier = match[2]?.trim()
  const action = toolAction(tool)
  const rawResource = specifier && specifier !== "*" ? specifier : "*"
  const resource =
    action === "shell" && (rawResource.endsWith(":*") || rawResource.endsWith(" *"))
      ? `${rawResource.slice(0, -2)}*`
      : rawResource
  return { action, resource, effect }
}

/** Parse Claude-style `{ allow, ask, deny }` permission lists into Openmi permission rules. */
export function parsePermissionMap(value: Record<string, unknown>): {
  readonly rules: ClaudePermissionRule[]
  readonly issues: PermissionParseIssue[]
} {
  const rules: ClaudePermissionRule[] = []
  const issues: PermissionParseIssue[] = []
  for (const effect of effectOrder) {
    if (!Object.hasOwn(value, effect)) continue
    const patterns = value[effect]
    if (!Array.isArray(patterns)) {
      issues.push({ path: ["permissions", effect], message: "skipped malformed rule list" })
      continue
    }
    patterns.forEach((raw, index) => {
      if (typeof raw !== "string") {
        issues.push({ path: ["permissions", effect, String(index)], message: "skipped malformed permission rule" })
        return
      }
      const rule = parsePermissionRule(raw, effect)
      if (!rule) {
        issues.push({ path: ["permissions", effect, String(index)], message: "skipped malformed permission rule" })
        return
      }
      rules.push(rule)
    })
  }
  return { rules, issues }
}

/** Translates Claude-style nested hooks (or already-flat entries) into flat Openmi event entries. */
export function translateClaudeHooks(hooks: unknown, warnings: string[] = []): Record<string, ClaudeHookEntry[]> {
  if (!isRecord(hooks)) return {}
  const result: Record<string, ClaudeHookEntry[]> = {}
  for (const event of CLAUDE_HOOK_EVENTS) {
    const groups = hooks[event]
    if (groups === undefined) continue
    if (!Array.isArray(groups)) {
      warnings.push(`hooks.${event} is not a list; skipped`)
      continue
    }
    const entries: ClaudeHookEntry[] = []
    for (const group of groups) {
      if (!isRecord(group)) continue
      const matcher = translateMatcher(group.matcher)
      const nested = Array.isArray(group.hooks) ? group.hooks : [group]
      for (const hook of nested) {
        if (!isRecord(hook) || typeof hook.command !== "string" || !hook.command.trim()) continue
        const timeout =
          typeof hook.timeout_ms === "number" && Number.isFinite(hook.timeout_ms)
            ? Math.max(0, Math.round(hook.timeout_ms))
            : typeof hook.timeout === "number" && Number.isFinite(hook.timeout)
              ? Math.max(0, Math.round(hook.timeout * 1000))
              : undefined
        entries.push({
          ...(matcher ? { matcher } : {}),
          command: hook.command,
          ...(timeout !== undefined ? { timeout_ms: timeout } : {}),
        })
      }
    }
    if (entries.length) result[event] = entries
  }
  return result
}

/**
 * Extracts shell hooks from `.openmi/settings.json` (both flat top-level event arrays written by
 * `openmi import-claude` and Claude-style nested `{ hooks: { ... } }` blocks).
 */
export function parseSettingsHooks(input: unknown, warnings: string[] = []): Record<string, ClaudeHookEntry[]> {
  if (!isRecord(input)) return {}
  const result: Record<string, ClaudeHookEntry[]> = {}
  const merge = (source: Record<string, ClaudeHookEntry[]>) => {
    for (const [event, entries] of Object.entries(source)) {
      const existing = result[event] ?? []
      existing.push(...entries)
      result[event] = existing
    }
  }
  if (isRecord(input.hooks)) merge(translateClaudeHooks(input.hooks, warnings))
  merge(translateClaudeHooks(input, warnings))
  return result
}

/** Candidate names for a runtime tool/action when evaluating `.openmi/settings.json` hook matchers. */
export function runtimeToolNames(tool: string): readonly string[] {
  const aliases = runtimeToolAliases[tool]
  if (aliases) return aliases
  if (tool.includes("_")) {
    const first = tool.indexOf("_")
    return [tool, `mcp__${tool.slice(0, first)}__${tool.slice(first + 1)}`]
  }
  return [tool]
}

/** Evaluates a hook matcher (empty/`*`, pipe-separated names, or JS RegExp) against a tool or event target. */
export function matchesHookMatcher(matcher: string | undefined, target: string | undefined): boolean {
  const trimmed = matcher?.trim()
  if (!trimmed || trimmed === "*") return true
  if (!target) return false
  const candidates = runtimeToolNames(target)
  const parts = trimmed.split("|").map((part) => part.trim()).filter(Boolean)
  if (parts.length > 0 && parts.every((part) => !/[*?[\](){}^$+\\]/.test(part))) {
    const expanded = new Set(parts.flatMap((part) => [part, hookToolNames[part] ?? part, toolAction(part)]))
    return candidates.some((candidate) => expanded.has(candidate))
  }
  try {
    const regex = new RegExp(`^(?:${trimmed})$`)
    return candidates.some((candidate) => regex.test(candidate))
  } catch {
    return candidates.includes(trimmed)
  }
}

function translateMatcher(value: unknown) {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed
    .split("|")
    .map((part) => {
      const token = part.trim()
      if (!token) return token
      if (/[*?[\](){}^$+\\]/.test(token)) return token
      return hookToolNames[token] ?? token
    })
    .join("|")
}
