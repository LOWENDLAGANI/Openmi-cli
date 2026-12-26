import { copyFile, cp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { EOL } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { parse as parseJsonc, type ParseError } from "jsonc-parser"
import { ClaudeCompat } from "@opencode/util/claude-compat"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { errorMessage } from "../../util/error"

export const CLAUDE_HOOK_EVENTS = ClaudeCompat.CLAUDE_HOOK_EVENTS

export type ClaudeHookEntry = ClaudeCompat.ClaudeHookEntry
export type ClaudePermissionRule = ClaudeCompat.ClaudePermissionRule

export const translateClaudeHooks = ClaudeCompat.translateClaudeHooks

type ImportFileStatus = "copy" | "overwrite" | "skip" | "duplicate"

export type ClaudeImportFile = {
  readonly kind: "command" | "skill" | "agent"
  readonly source: string
  readonly target: string
  readonly status: ImportFileStatus
  readonly reason?: string
}

export type ClaudeImportPlan = {
  readonly root: string
  readonly files: ClaudeImportFile[]
  readonly settings?: {
    readonly sources: string[]
    readonly target: string
    readonly content: Record<string, unknown>
    readonly permissions: number
    readonly hooks: number
    readonly changed: boolean
  }
  readonly mcp?: {
    readonly source: string
    readonly target: string
    readonly content: Record<string, unknown>
    readonly added: string[]
    readonly skipped: string[]
    readonly changed: boolean
  }
  readonly warnings: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function relative(root: string, filepath: string) {
  return path.relative(root, filepath).split(path.sep).join("/")
}

function normalizePermissionRules(input: unknown, warnings: string[]): ClaudePermissionRule[] {
  if (Array.isArray(input)) {
    return input.flatMap((item) => {
      if (
        isRecord(item) &&
        typeof item.action === "string" &&
        typeof item.resource === "string" &&
        (item.effect === "allow" || item.effect === "ask" || item.effect === "deny")
      )
        return [{ action: item.action, resource: item.resource, effect: item.effect }]
      warnings.push("skipped malformed permission rule in existing .openmi/settings.json")
      return []
    })
  }
  if (!isRecord(input)) return []
  const parsed = ClaudeCompat.parsePermissionMap(input)
  for (const issue of parsed.issues) {
    warnings.push(issue.message)
  }
  return parsed.rules
}

function ruleKey(rule: ClaudePermissionRule) {
  return JSON.stringify([rule.action, rule.resource, rule.effect])
}

function hookKey(event: string, entry: ClaudeHookEntry) {
  return JSON.stringify([event, entry.matcher ?? "", entry.command, entry.timeout_ms ?? null])
}

type LoadedSettings = {
  readonly permissions?: Record<string, unknown>
  readonly nativePermissions?: unknown
  readonly hooks?: Record<string, ClaudeHookEntry[]>
}

function readClaudeSettings(input: unknown, source: string, warnings: string[]): LoadedSettings {
  if (!isRecord(input)) {
    warnings.push(`${source} is not a JSON object; skipped`)
    return {}
  }
  const permissions = isRecord(input.permissions)
    ? {
        allow: Array.isArray(input.permissions.allow) ? input.permissions.allow : [],
        ask: Array.isArray(input.permissions.ask) ? input.permissions.ask : [],
        deny: Array.isArray(input.permissions.deny) ? input.permissions.deny : [],
      }
    : undefined
  const hooks = translateClaudeHooks(input.hooks, warnings)
  return {
    ...(permissions ? { permissions } : {}),
    ...(Object.keys(hooks).length ? { hooks } : {}),
  }
}

async function readJsonc(filepath: string, warnings: string[]): Promise<unknown | undefined> {
  const text = await readFile(filepath, "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  const errors: ParseError[] = []
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  if (errors.length) {
    warnings.push(`${filepath} is not valid JSON or JSONC; skipped`)
    return undefined
  }
  return parsed
}

type Candidate = {
  readonly kind: ClaudeImportFile["kind"]
  readonly source: string
  readonly target: string
}

async function walkMarkdown(directory: string): Promise<string[]> {
  const files: string[] = []
  const queue = [directory]
  for (const current of queue) {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => undefined)
    if (!entries) continue
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) queue.push(target)
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) files.push(target)
    }
  }
  return files.toSorted()
}

async function exists(filepath: string) {
  return stat(filepath).then(
    () => true,
    () => false,
  )
}

/** Builds an import plan without writing anything to disk. */
export async function buildClaudeImportPlan(directory: string, force = false): Promise<ClaudeImportPlan> {
  const root = path.resolve(directory)
  const claude = path.join(root, ".claude")
  const warnings: string[] = []
  const candidates: Candidate[] = []

  for (const command of await walkMarkdown(path.join(claude, "commands"))) {
    const relativePath = path.relative(path.join(claude, "commands"), command).replace(/\\/g, "/").replace(/\.md$/i, "")
    // Commands become skills; nested command folders flatten with "-" so the skill name stays valid.
    const name = relativePath.split("/").join("-")
    candidates.push({ kind: "command", source: command, target: path.join(root, ".openmi", "skills", `${name}.md`) })
  }
  for (const skill of await walkMarkdown(path.join(claude, "skills"))) {
    const relativePath = path.relative(path.join(claude, "skills"), skill)
    candidates.push({ kind: "skill", source: skill, target: path.join(root, ".openmi", "skills", relativePath) })
  }
  for (const agent of await walkMarkdown(path.join(claude, "agents"))) {
    const relativePath = path.relative(path.join(claude, "agents"), agent)
    candidates.push({ kind: "agent", source: agent, target: path.join(root, ".openmi", "agents", relativePath) })
  }

  const files: ClaudeImportFile[] = []
  const seenTargets = new Set<string>()
  for (const candidate of candidates) {
    const source = relative(root, candidate.source)
    const target = relative(root, candidate.target)
    const key = target.toLowerCase()
    if (seenTargets.has(key)) {
      files.push({ kind: candidate.kind, source, target, status: "duplicate", reason: "target already planned" })
      continue
    }
    seenTargets.add(key)
    if (await exists(candidate.target)) {
      files.push(
        force
          ? { kind: candidate.kind, source, target, status: "overwrite" }
          : { kind: candidate.kind, source, target, status: "skip", reason: "already exists; use --force" },
      )
      continue
    }
    files.push({ kind: candidate.kind, source, target, status: "copy" })
  }

  const settings = await planSettings(root, claude, warnings)
  const mcp = await planMcp(root, warnings, force)
  return {
    root,
    files,
    ...(settings ? { settings } : {}),
    ...(mcp ? { mcp } : {}),
    warnings,
  }
}

async function planSettings(root: string, claude: string, warnings: string[]) {
  const sources: string[] = []
  const claudePermissions: Record<string, unknown> = { allow: [] as unknown[], ask: [] as unknown[], deny: [] as unknown[] }
  const importedHooks = new Map<string, ClaudeHookEntry>()
  const hookList: Array<{ event: string; entry: ClaudeHookEntry }> = []

  for (const name of ["settings.json", "settings.local.json"]) {
    const filepath = path.join(claude, name)
    if (!(await exists(filepath))) continue
    sources.push(relative(root, filepath))
    const parsed = await readJsonc(filepath, warnings)
    if (parsed === undefined) continue
    const loaded = readClaudeSettings(parsed, relative(root, filepath), warnings)
    if (loaded.permissions) {
      for (const effect of ["allow", "ask", "deny"] as const) {
        const list = loaded.permissions[effect]
        if (Array.isArray(list)) (claudePermissions[effect] as unknown[]).push(...list)
      }
    }
    for (const [event, entries] of Object.entries(loaded.hooks ?? {})) {
      for (const entry of entries) {
        const key = hookKey(event, entry)
        if (importedHooks.has(key)) continue
        importedHooks.set(key, entry)
        hookList.push({ event, entry })
      }
    }
  }
  if (sources.length === 0) return undefined

  const target = path.join(root, ".openmi", "settings.json")
  const existing = await readJsonc(target, warnings)
  const content: Record<string, unknown> = isRecord(existing) ? { ...existing } : {}
  if (existing !== undefined && !isRecord(existing)) warnings.push(`.openmi/settings.json is not a JSON object; replacing it`)

  const rules: ClaudePermissionRule[] = []
  const seenRules = new Set<string>()
  const existingPermissions = normalizePermissionRules(content.permissions, warnings)
  for (const rule of existingPermissions) {
    const key = ruleKey(rule)
    if (seenRules.has(key)) continue
    seenRules.add(key)
    rules.push(rule)
  }
  const importedRules = normalizePermissionRules(claudePermissions, warnings)
  for (const rule of importedRules) {
    const key = ruleKey(rule)
    if (seenRules.has(key)) continue
    seenRules.add(key)
    rules.push(rule)
  }
  if (rules.length) content.permissions = rules

  const existingHooks = new Map<string, ClaudeHookEntry>()
  const existingEventLists = new Map<string, Array<Record<string, unknown>>>()
  for (const event of CLAUDE_HOOK_EVENTS) {
    const raw = content[event]
    if (!Array.isArray(raw)) continue
    const kept = raw.filter(isRecord)
    existingEventLists.set(event, kept.map((item) => ({ ...item })))
    for (const item of kept) {
      if (typeof item.command !== "string") continue
      const entry: ClaudeHookEntry = {
        ...(typeof item.matcher === "string" ? { matcher: item.matcher } : {}),
        command: item.command,
        ...(typeof item.timeout_ms === "number" ? { timeout_ms: item.timeout_ms } : {}),
      }
      existingHooks.set(hookKey(event, entry), entry)
    }
  }
  for (const { event, entry } of hookList) {
    const key = hookKey(event, entry)
    if (existingHooks.has(key)) continue
    existingHooks.set(key, entry)
    const list = existingEventLists.get(event) ?? []
    list.push(entry as unknown as Record<string, unknown>)
    existingEventLists.set(event, list)
  }
  for (const [event, list] of existingEventLists) {
    if (list.length) content[event] = list
  }

  const existingText = JSON.stringify(isRecord(existing) ? existing : {})
  const changed = JSON.stringify(content) !== existingText
  return {
    sources,
    target: relative(root, target),
    content,
    permissions: importedRules.length,
    hooks: hookList.length,
    changed,
  }
}

async function planMcp(root: string, warnings: string[], force: boolean) {
  const sourcePath = path.join(root, ".mcp.json")
  if (!(await exists(sourcePath))) return undefined
  const parsed = await readJsonc(sourcePath, warnings)
  if (parsed === undefined) return undefined
  if (!isRecord(parsed)) {
    warnings.push(".mcp.json is not a JSON object; skipped")
    return undefined
  }
  const rawServers = isRecord(parsed.mcpServers) ? parsed.mcpServers : isRecord(parsed.servers) ? parsed.servers : undefined
  if (!rawServers) {
    warnings.push(".mcp.json has no mcpServers object; skipped")
    return undefined
  }
  const target = path.join(root, ".openmi", "mcp.json")
  const existing = await readJsonc(target, warnings)
  // Existing server names are kept unless `force` is set.
  const content: Record<string, unknown> = isRecord(existing) ? { ...existing } : {}
  const existingServers = isRecord(content.mcpServers) ? { ...content.mcpServers } : {}
  const merged: Record<string, unknown> = { ...existingServers }
  const added: string[] = []
  const skipped: string[] = []
  for (const [name, config] of Object.entries(rawServers)) {
    if (!isRecord(config)) {
      warnings.push(`mcpServers.${name} is not an object; skipped`)
      continue
    }
    if (Object.hasOwn(existingServers, name) && !force) {
      skipped.push(name)
      continue
    }
    merged[name] = config
    added.push(name)
  }
  content.mcpServers = merged
  const changed = added.some((name) => JSON.stringify(existingServers[name]) !== JSON.stringify(merged[name]))
  return {
    source: ".mcp.json",
    target: relative(root, target),
    content,
    added,
    skipped,
    changed,
  }
}

/** Applies a plan, backing up `.openmi/` first and skipping existing targets unless `force` is true. */
export async function applyClaudeImport(
  plan: ClaudeImportPlan,
  force = false,
): Promise<{ backup?: string; copied: number; overwritten: number; skipped: number; warnings: string[] }> {
  const openmi = path.join(plan.root, ".openmi")
  let backup: string | undefined
  if (await exists(openmi)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const backupPath = path.join(openmi, "backups", `import-claude-${stamp}`)
    await mkdir(backupPath, { recursive: true })
    const entries = await readdir(openmi, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === "backups") continue
      await cp(path.join(openmi, entry.name), path.join(backupPath, entry.name), { recursive: true, force: true })
    }
    backup = relative(plan.root, backupPath)
  }

  let copied = 0
  let overwritten = 0
  let skipped = 0
  for (const file of plan.files) {
    const source = path.join(plan.root, file.source)
    const target = path.join(plan.root, file.target)
    const targetExists = await exists(target)
    if (file.status === "skip" || file.status === "duplicate" || (targetExists && !force)) {
      skipped++
      continue
    }
    await mkdir(path.dirname(target), { recursive: true })
    await copyFile(source, target)
    if (targetExists) overwritten++
    else copied++
  }

  if (plan.settings?.changed) {
    const target = path.join(plan.root, plan.settings.target)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, JSON.stringify(plan.settings.content, null, 2) + "\n", "utf8")
  }

  if (plan.mcp) {
    const target = path.join(plan.root, plan.mcp.target)
    const existing = await readJsonc(target, [])
    const existingServers = isRecord(existing) && isRecord(existing.mcpServers) ? existing.mcpServers : {}
    const content: Record<string, unknown> = isRecord(existing) ? { ...existing } : {}
    const servers: Record<string, unknown> = { ...existingServers }
    let changed = false
    for (const name of plan.mcp.added) {
      if (Object.hasOwn(existingServers, name) && !force) continue
      const sourceServers = isRecord(plan.mcp.content.mcpServers) ? plan.mcp.content.mcpServers : {}
      if (!Object.hasOwn(sourceServers, name)) continue
      if (JSON.stringify(existingServers[name]) !== JSON.stringify(sourceServers[name])) changed = true
      servers[name] = sourceServers[name]
    }
    content.mcpServers = servers
    if (changed) {
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, JSON.stringify(content, null, 2) + "\n", "utf8")
    }
  }

  return { backup, copied, overwritten, skipped, warnings: plan.warnings }
}

function formatPlan(plan: ClaudeImportPlan) {
  const lines: string[] = []
  for (const file of plan.files) {
    if (file.status === "copy") lines.push(`  copy ${file.source} -> ${file.target}`)
    else if (file.status === "overwrite") lines.push(`  overwrite ${file.source} -> ${file.target}`)
    else if (file.status === "skip") lines.push(`  skip ${file.source} -> ${file.target} (${file.reason})`)
    else lines.push(`  skip ${file.source} -> ${file.target} (${file.reason})`)
  }
  if (plan.settings) {
    const detail = [
      plan.settings.permissions ? `${plan.settings.permissions} permission rule${plan.settings.permissions === 1 ? "" : "s"}` : undefined,
      plan.settings.hooks ? `${plan.settings.hooks} hook${plan.settings.hooks === 1 ? "" : "s"}` : undefined,
    ].filter(Boolean)
    lines.push(
      `  merge ${plan.settings.sources.join(" + ")} -> ${plan.settings.target}${detail.length ? ` (${detail.join(", ")})` : ""}${plan.settings.changed ? "" : " (up to date)"}`,
    )
  }
  if (plan.mcp) {
    const detail = [
      ...plan.mcp.added.map((name) => `add ${name}`),
      ...plan.mcp.skipped.map((name) => `skip ${name} (already exists; use --force)`),
    ]
    lines.push(
      `  merge ${plan.mcp.source} -> ${plan.mcp.target}${detail.length ? ` (${detail.join(", ")})` : ""}${plan.mcp.changed ? "" : " (up to date)"}`,
    )
  }
  for (const warning of plan.warnings) lines.push(`  warning: ${warning}`)
  return lines
}

export default Runtime.handler(
  Commands.commands["import-claude"],
  Effect.fn("cli.import-claude")(function* (input) {
    const plan = yield* Effect.tryPromise({
      try: () => buildClaudeImportPlan(process.cwd(), input.force),
      catch: (cause) => new Error(errorMessage(cause)),
    })
    const lines = formatPlan(plan)
    if (lines.length === 0) {
      process.stdout.write("No Claude Code files found to import." + EOL)
      return
    }
    if (input.dryRun) {
      process.stdout.write(["Claude Code import plan:", ...lines, "Dry run: nothing was changed."].join(EOL) + EOL)
      return
    }
    const result = yield* Effect.tryPromise({
      try: () => applyClaudeImport(plan, input.force),
      catch: (cause) => new Error(errorMessage(cause)),
    })
    const summary = [
      "Claude Code import complete.",
      ...(result.backup ? [`Backed up .openmi/ to ${result.backup}`] : []),
      ...lines,
      `Imported ${result.copied} file${result.copied === 1 ? "" : "s"}${
        result.overwritten ? `, overwrote ${result.overwritten}` : ""
      }${result.skipped ? `, skipped ${result.skipped}` : ""}.`,
    ]
    process.stdout.write(summary.join(EOL) + EOL)
  }),
)
