export * as ConfigShellHooksPlugin from "./shell-hooks.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import { Tool } from "@opencode/schema/tool"
import { ClaudeCompat } from "@opencode/util/claude-compat"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { isRecord } from "@opencode/util/record"
import { Duration, Effect, Option, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { parse, type ParseError } from "jsonc-parser"
import path from "path"
import { Config } from "../../config.js"
import { Environment } from "../../environment/index.js"
import { Location } from "../../location.js"
import { Session } from "../../session.js"
import { ShellSelect } from "../../shell/select.js"

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 64 * 1024
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

type HookMap = Partial<Record<ClaudeCompat.ClaudeHookEvent, ClaudeCompat.ClaudeHookEntry[]>>

type HookExecution = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly json?: Record<string, unknown>
}

export const Plugin = define({
  id: "openmi.config.shell-hooks",
  effect: Effect.fn("ConfigShellHooksPlugin")(function* (ctx) {
    const environment = yield* Environment.Service
    if (!environment.local) return

    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const processes = yield* AppProcess.Service
    const sessions = yield* Session.Service
    const shellSelect = yield* ShellSelect.Service

    const state: { hooks: HookMap } = { hooks: {} }

    const load = Effect.fn("ConfigShellHooksPlugin.load")(function* () {
      const entries = yield* config.entries()
      const files = settingsFiles(entries)
      const next: HookMap = {}
      for (const filepath of files) {
        const text = yield* fs.readFileStringSafe(filepath).pipe(Effect.orElseSucceed(() => undefined))
        if (text === undefined) continue
        const errors: ParseError[] = []
        const parsed: unknown = parse(text, errors, { allowTrailingComma: true })
        if (errors.length) continue
        const warnings: string[] = []
        const extracted = ClaudeCompat.parseSettingsHooks(parsed, warnings)
        for (const warning of warnings) {
          yield* Effect.logWarning("shell hook configuration diagnostic", { filepath, warning })
        }
        for (const event of ClaudeCompat.CLAUDE_HOOK_EVENTS) {
          const list = extracted[event]
          if (!list?.length) continue
          const existing = next[event] ?? []
          existing.push(...list)
          next[event] = existing
        }
      }
      state.hooks = next
    })

    const runEntry = Effect.fnUntraced(function* (
      eventName: ClaudeCompat.ClaudeHookEvent,
      entry: ClaudeCompat.ClaudeHookEntry,
      payload: Record<string, unknown>,
      sessionID?: string,
    ) {
      const resolvedShell = yield* shellSelect.resolve({ priority: "config" }).pipe(Effect.orElseSucceed(() => undefined))
      if (!resolvedShell) return undefined
      // PowerShell's `-Command` swallows raw stdin and collapses non-zero exit codes (such as exit 2)
      // to 0/1. Use cmd.exe on Windows (or Git Bash when the command invokes a `.sh` script).
      const shell =
        process.platform === "win32" && ShellSelect.ps(resolvedShell)
          ? /(?:^|\s)[^\s"']*\.sh(?:\s|$|"|')/i.test(entry.command)
            ? (ShellSelect.gitbash() ?? process.env.COMSPEC ?? "cmd.exe")
            : (process.env.COMSPEC ?? "cmd.exe")
          : resolvedShell
      const timeout = Duration.millis(
        entry.timeout_ms !== undefined && entry.timeout_ms > 0 ? entry.timeout_ms : DEFAULT_TIMEOUT_MS,
      )
      const env: Record<string, string | undefined> = {
        ...process.env,
        OPENMI_PROJECT_DIR: location.directory,
        OPENMI_HOOK_EVENT: eventName,
        ...(sessionID ? { OPENMI_SESSION_ID: sessionID } : {}),
      }
      const command = ChildProcess.make(shell, ShellSelect.args(shell, entry.command), {
        cwd: location.directory,
        env,
      })
      const result = yield* processes
        .run(command, {
          stdin: JSON.stringify(payload),
          timeout,
          maxOutputBytes: MAX_OUTPUT_BYTES,
          maxErrorBytes: MAX_OUTPUT_BYTES,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("shell hook execution failed", {
              event: eventName,
              command: entry.command,
              error: error.message,
            }).pipe(Effect.as(undefined)),
          ),
        )
      if (!result) return undefined
      const stdout = result.stdout.toString("utf8").trim()
      const stderr = result.stderr.toString("utf8").trim()
      const decoded = stdout.startsWith("{") ? Option.getOrUndefined(decodeJson(stdout)) : undefined
      return {
        exitCode: result.exitCode,
        stdout,
        stderr,
        ...(isRecord(decoded) ? { json: decoded } : {}),
      }
    })

    const matching = (eventName: ClaudeCompat.ClaudeHookEvent, target?: string) =>
      (state.hooks[eventName] ?? []).filter((entry) => ClaudeCompat.matchesHookMatcher(entry.matcher, target))

    yield* ctx.event.subscribe({ types: ["config.updated"] }).pipe(
      Stream.runForEach(() => load()),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* load()

    yield* ctx.tool.hook(
      "execute.before",
      Effect.fnUntraced(function* (evt) {
        const entries = matching("PreToolUse", evt.tool)
        if (entries.length === 0) return
        const payload = {
          hook_event_name: "PreToolUse",
          session_id: evt.sessionID,
          cwd: location.directory,
          tool_name: evt.tool,
          tool_input: evt.input,
          tool_call_id: evt.id,
          agent: evt.agent,
        }
        for (const entry of entries) {
          const outcome = yield* runEntry("PreToolUse", entry, payload, evt.sessionID)
          if (!outcome) continue
          const blocked = preToolBlockReason(outcome, entry.command)
          if (blocked !== undefined) return yield* new Tool.Error({ message: blocked })
          if (outcome.exitCode !== 0) {
            yield* Effect.logWarning("PreToolUse hook exited non-zero", {
              command: entry.command,
              exitCode: outcome.exitCode,
              stderr: outcome.stderr,
            })
          }
        }
      }),
    )

    yield* ctx.tool.hook(
      "execute.after",
      Effect.fnUntraced(function* (evt) {
        const entries = matching("PostToolUse", evt.tool)
        if (entries.length === 0) return
        const payload = {
          hook_event_name: "PostToolUse",
          session_id: evt.sessionID,
          cwd: location.directory,
          tool_name: evt.tool,
          tool_input: evt.input,
          tool_call_id: evt.id,
          agent: evt.agent,
          status: evt.status,
          ...(evt.status === "completed" ? { tool_response: evt.result } : { tool_error: evt.error.message }),
        }
        for (const entry of entries) {
          const outcome = yield* runEntry("PostToolUse", entry, payload, evt.sessionID)
          if (outcome && outcome.exitCode !== 0) {
            yield* Effect.logWarning("PostToolUse hook exited non-zero", {
              command: entry.command,
              exitCode: outcome.exitCode,
              stderr: outcome.stderr,
            })
          }
        }
      }),
    )

    yield* ctx.permission.hook(
      "evaluate",
      Effect.fnUntraced(function* (evt) {
        const entries = matching("PermissionRequest", evt.action)
        if (entries.length === 0) return
        const payload = {
          hook_event_name: "PermissionRequest",
          session_id: evt.sessionID,
          cwd: location.directory,
          action: evt.action,
          resources: evt.resources,
          effect: evt.effect,
          ...(evt.agent ? { agent: evt.agent } : {}),
        }
        for (const entry of entries) {
          const outcome = yield* runEntry("PermissionRequest", entry, payload, evt.sessionID)
          if (!outcome) continue
          const decision = permissionDecision(outcome, entry.command)
          if (!decision) continue
          evt.effect = decision.effect
          if (decision.message) evt.message = decision.message
          if (decision.effect === "deny") return
        }
      }),
    )

    yield* ctx.session.hook(
      "prompt",
      Effect.fnUntraced(function* (evt) {
        const entries = matching("UserPromptSubmit")
        if (entries.length === 0) return
        const payload = {
          hook_event_name: "UserPromptSubmit",
          session_id: evt.sessionID,
          cwd: location.directory,
          message_id: evt.messageID,
          prompt: evt.prompt.text,
        }
        for (const entry of entries) {
          const outcome = yield* runEntry("UserPromptSubmit", entry, payload, evt.sessionID)
          if (!outcome || outcome.exitCode !== 0) continue
          const context = additionalContext(outcome.json)
          if (context) {
            evt.prompt.text = evt.prompt.text ? `${evt.prompt.text}\n\n${context}` : context
          }
        }
      }),
    )

    yield* ctx.session.hook(
      "compaction",
      Effect.fnUntraced(function* (evt) {
        const entries = matching("PreCompact")
        if (entries.length === 0) return
        const payload = {
          hook_event_name: "PreCompact",
          session_id: evt.sessionID,
          cwd: location.directory,
          agent: evt.agent,
        }
        for (const entry of entries) {
          yield* runEntry("PreCompact", entry, payload, evt.sessionID)
        }
      }),
    )

    yield* ctx.session.hook(
      "experimental.idle",
      Effect.fnUntraced(function* (evt) {
        const stopEntries = matching("Stop")
        const subagentEntries = matching("SubagentStop")
        if (stopEntries.length === 0 && subagentEntries.length === 0) return
        const info = yield* sessions.get(evt.sessionID).pipe(Effect.orElseSucceed(() => undefined))
        const isSubagent = info?.parentID !== undefined
        const eventName = isSubagent ? "SubagentStop" : "Stop"
        const entries = isSubagent ? subagentEntries : stopEntries
        if (entries.length === 0) return
        const payload = {
          hook_event_name: eventName,
          session_id: evt.sessionID,
          ...(info?.parentID ? { parent_session_id: info.parentID } : {}),
          cwd: location.directory,
          background: evt.background,
        }
        for (const entry of entries) {
          yield* runEntry(eventName, entry, payload, evt.sessionID)
        }
      }),
    )

    yield* ctx.experimental.push.hook(
      "send",
      Effect.fnUntraced(function* (evt) {
        const entries = matching("Notification", evt.type)
        if (entries.length === 0) return
        const payload = {
          hook_event_name: "Notification",
          session_id: evt.sessionID,
          cwd: evt.directory,
          notification_type: evt.type,
          title: evt.title,
          message: evt.body,
        }
        for (const entry of entries) {
          yield* runEntry("Notification", entry, payload, evt.sessionID)
        }
      }),
    )

    yield* ctx.event.subscribe({ types: ["session.created", "session.deleted"] }).pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (event) {
          if (event.type === "session.created") {
            const entries = matching("SessionStart")
            if (entries.length === 0) return
            const payload = {
              hook_event_name: "SessionStart",
              session_id: event.data.sessionID,
              cwd: location.directory,
              ...(event.data.parentID ? { parent_session_id: event.data.parentID } : {}),
            }
            for (const entry of entries) {
              yield* runEntry("SessionStart", entry, payload, event.data.sessionID)
            }
            return
          }
          if (event.type === "session.deleted") {
            const entries = matching("SessionEnd")
            if (entries.length === 0) return
            const payload = {
              hook_event_name: "SessionEnd",
              session_id: event.data.sessionID,
              cwd: location.directory,
            }
            for (const entry of entries) {
              yield* runEntry("SessionEnd", entry, payload, event.data.sessionID)
            }
          }
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})

function settingsFiles(entries: readonly Entry[]): string[] {
  const seen = new Set<string>()
  const files: string[] = []
  const add = (filepath: string) => {
    const resolved = path.resolve(filepath)
    if (seen.has(resolved)) return
    seen.add(resolved)
    files.push(resolved)
  }
  for (const entry of entries) {
    if (entry.type === "document" && entry.path && path.basename(entry.path) === "settings.json") {
      add(entry.path)
      continue
    }
    if (entry.type === "directory") {
      add(path.join(entry.path, "settings.json"))
    }
  }
  return files
}

function preToolBlockReason(outcome: HookExecution, command: string): string | undefined {
  if (outcome.exitCode === 2) {
    return outcome.stderr || outcome.stdout || `Blocked by PreToolUse hook: ${command}`
  }
  if (outcome.exitCode !== 0 || !outcome.json) return undefined
  const json = outcome.json
  if (json.continue === false) {
    return stringField(json.stopReason) ?? stringField(json.reason) ?? `Blocked by PreToolUse hook: ${command}`
  }
  if (json.decision === "block" || json.decision === "deny") {
    return stringField(json.reason) ?? `Blocked by PreToolUse hook: ${command}`
  }
  if (isRecord(json.hookSpecificOutput) && json.hookSpecificOutput.permissionDecision === "deny") {
    return (
      stringField(json.hookSpecificOutput.permissionDecisionReason) ??
      stringField(json.reason) ??
      `Blocked by PreToolUse hook: ${command}`
    )
  }
  return undefined
}

function permissionDecision(
  outcome: HookExecution,
  command: string,
): { readonly effect: "allow" | "deny"; readonly message?: string } | undefined {
  if (outcome.exitCode === 2) {
    return { effect: "deny", message: outcome.stderr || outcome.stdout || `Denied by PermissionRequest hook: ${command}` }
  }
  if (outcome.exitCode !== 0 || !outcome.json) return undefined
  const json = outcome.json
  if (json.decision === "deny" || json.decision === "block") {
    return { effect: "deny", message: stringField(json.reason) }
  }
  if (json.decision === "allow") return { effect: "allow" }
  if (isRecord(json.hookSpecificOutput) && isRecord(json.hookSpecificOutput.decision)) {
    const behavior = json.hookSpecificOutput.decision.behavior
    if (behavior === "deny") {
      return { effect: "deny", message: stringField(json.hookSpecificOutput.decision.message) }
    }
    if (behavior === "allow") return { effect: "allow" }
  }
  return undefined
}

function additionalContext(json: Record<string, unknown> | undefined): string | undefined {
  if (!json) return undefined
  const direct = stringField(json.additionalContext)
  if (direct) return direct
  if (isRecord(json.hookSpecificOutput)) return stringField(json.hookSpecificOutput.additionalContext)
  return undefined
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}
