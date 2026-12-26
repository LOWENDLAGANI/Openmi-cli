export * as Skills from "./skills.js"

import { mkdir, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export const MAX_SKILL_BYTES = 64 * 1024
export const MAX_SKILL_DESCRIPTION = 200
export const SKILL_NAME_PATTERN = /^[a-z0-9_-]{1,48}$/

export type SkillScope = "global" | "project"

export type SkillSourceKind = "project .openmi" | "project .claude" | "project .agents" | "global Openmi" | "global Claude" | "global .agents"

export type SkillEntry = {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly path: string
  readonly directory: string
  readonly source: SkillSourceKind
}

export type Frontmatter = {
  readonly data: Readonly<Record<string, unknown>>
  readonly body: string
}

export type SkillMetadata = {
  readonly name: string
  readonly description: string
  readonly allowedTools?: readonly string[]
}

export type InstallResult = {
  readonly name: string
  readonly path: string
  readonly scope: SkillScope
  readonly overwritten: boolean
}

type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

const fileEncoding = "utf8"

/** Parses the small YAML frontmatter subset skill files use: scalars, inline lists, and block lists. */
export function parseFrontmatter(content: string): Frontmatter | undefined {
  const normalized = content.replace(/^\uFEFF/, "")
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalized)
  if (!match) return undefined
  const data: Record<string, unknown> = {}
  const lines = match[1]!.split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (!line.trim() || line.trimStart().startsWith("#")) continue
    if (/^\s/.test(line)) continue
    const entry = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
    if (!entry) continue
    const key = entry[1]!
    const raw = entry[2]!.trim()
    if (raw === "|" || raw === "|-" || raw === ">" || raw === ">-") {
      const folded = raw.startsWith(">")
      const block: string[] = []
      while (index + 1 < lines.length && (/^\s+/.test(lines[index + 1]!) || !lines[index + 1]!.trim())) {
        const next = lines[++index]!
        block.push(next.replace(/^\s{1,2}/, ""))
      }
      data[key] = folded ? block.filter(Boolean).join(" ").trim() : block.join("\n").trimEnd()
      continue
    }
    if (raw === "") {
      const items: string[] = []
      while (index + 1 < lines.length) {
        const next = lines[index + 1]!
        const item = /^\s*-\s+(.*)$/.exec(next)
        if (!item) break
        index++
        items.push(unquote(item[1]!.trim()))
      }
      data[key] = items.length ? items : ""
      continue
    }
    if (raw.startsWith("[") && raw.endsWith("]")) {
      data[key] = splitInlineList(raw.slice(1, -1)).map(unquote)
      continue
    }
    data[key] = unquote(raw)
  }
  return { data, body: normalized.slice(match[0].length) }
}

function splitInlineList(value: string) {
  const items: string[] = []
  let current = ""
  let quote: string | undefined
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!
    if (quote) {
      current += char
      if (char === "\\" && quote === '"') {
        current += value[++index] ?? ""
        continue
      }
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === ",") {
      if (current.trim()) items.push(current.trim())
      current = ""
      continue
    }
    current += char
  }
  if (current.trim()) items.push(current.trim())
  return items
}

function unquote(value: string) {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replace(/\\(["\\nrt])/g, (_, char: string) =>
        char === "n" ? "\n" : char === "r" ? "\r" : char === "t" ? "\t" : char,
      )
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  return value
}

/** Validates the documented skill header and size contract before saving a skill. */
export function validateSkill(content: string, fallbackName: string): Result<SkillMetadata> {
  const bytes = new TextEncoder().encode(content).byteLength
  if (bytes > MAX_SKILL_BYTES) {
    return { ok: false, error: `Skill file is too large (${bytes} bytes); the limit is ${MAX_SKILL_BYTES} bytes (64 KiB)` }
  }
  const frontmatter = parseFrontmatter(content)
  if (!frontmatter) {
    return { ok: false, error: "Skill file needs YAML frontmatter with at least a description" }
  }
  const rawName = frontmatter.data.name
  const name = (rawName === undefined ? fallbackName : typeof rawName === "string" ? rawName.trim() : "").trim()
  if (!SKILL_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      error: `Invalid skill name "${name}": use 1-48 lowercase letters, digits, "-" or "_" (or set name in frontmatter)`,
    }
  }
  const rawDescription = frontmatter.data.description
  const description = typeof rawDescription === "string" ? rawDescription.trim() : ""
  if (!description) {
    return { ok: false, error: "Skill description is required in frontmatter" }
  }
  if (description.length > MAX_SKILL_DESCRIPTION) {
    return {
      ok: false,
      error: `Skill description is too long (${description.length} chars); the limit is ${MAX_SKILL_DESCRIPTION} chars`,
    }
  }
  const rawTools = frontmatter.data["allowed-tools"]
  let allowedTools: string[] | undefined
  if (rawTools !== undefined && rawTools !== "") {
    const values = Array.isArray(rawTools)
      ? rawTools
      : typeof rawTools === "string"
        ? rawTools.split(",")
        : undefined
    if (!values || values.some((item) => typeof item !== "string" || !item.trim())) {
      return { ok: false, error: "allowed-tools must be a list of tool names" }
    }
    allowedTools = values.map((item) => (item as string).trim())
  }
  return { ok: true, value: { name, description, ...(allowedTools ? { allowedTools } : {}) } }
}

/** Global skills directory, or the project's `.openmi/skills` when `scope` is "project". */
export function skillInstallDirectory(input: {
  readonly globalConfig: string
  readonly projectDirectory: string
  readonly scope: SkillScope
}) {
  return input.scope === "project"
    ? path.join(input.projectDirectory, ".openmi", "skills")
    : path.join(input.globalConfig, "skills")
}

/** Reads a skill from a local `.md` file or an `https://` URL. Nothing is executed. */
export async function readSkillSource(source: string): Promise<{ readonly content: string; readonly fallbackName: string }> {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(source)) {
    if (!URL.canParse(source)) throw new Error("Skills can only be installed from a local .md file or an https:// URL")
    const url = new URL(source)
    if (url.protocol !== "https:") {
      throw new Error("Skills can only be installed from a local .md file or an https:// URL")
    }
    const response = await fetch(url.href)
    if (!response.ok) throw new Error(`Failed to download skill (${response.status} ${response.statusText})`)
    const declared = Number(response.headers.get("content-length"))
    if (Number.isFinite(declared) && declared > MAX_SKILL_BYTES) {
      throw new Error(`Skill file is too large (${declared} bytes); the limit is ${MAX_SKILL_BYTES} bytes (64 KiB)`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > MAX_SKILL_BYTES) {
      throw new Error(
        `Skill file is too large (${bytes.byteLength} bytes); the limit is ${MAX_SKILL_BYTES} bytes (64 KiB)`,
      )
    }
    return { content: new TextDecoder().decode(bytes), fallbackName: sourceStem(decodeURIComponent(url.pathname)) }
  }
  const file = path.resolve(source)
  if (path.extname(file).toLowerCase() !== ".md") {
    throw new Error("Skills can only be installed from a local .md file or an https:// URL")
  }
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile()) throw new Error(`Skill file not found: ${source}`)
  if (info.size > MAX_SKILL_BYTES) {
    throw new Error(`Skill file is too large (${info.size} bytes); the limit is ${MAX_SKILL_BYTES} bytes (64 KiB)`)
  }
  return { content: await readFile(file, fileEncoding), fallbackName: sourceStem(path.basename(file)) }
}

function sourceStem(name: string) {
  return name.replace(/\.md$/i, "")
}

/** Validates and saves a skill file into the global or project skills directory. */
export async function installSkill(input: {
  readonly content: string
  readonly fallbackName: string
  readonly scope: SkillScope
  readonly force: boolean
  readonly globalConfig: string
  readonly projectDirectory: string
}): Promise<InstallResult> {
  const validated = validateSkill(input.content, input.fallbackName)
  if (!validated.ok) throw new Error(validated.error)
  const directory = skillInstallDirectory(input)
  const target = path.join(directory, `${validated.value.name}.md`)
  const exists = await stat(target).then(
    (info) => info.isFile(),
    () => false,
  )
  if (exists && !input.force) {
    throw new Error(`Skill "${validated.value.name}" already exists at ${target} (use --force to overwrite)`)
  }
  await mkdir(directory, { recursive: true })
  await writeFile(target, input.content, fileEncoding)
  return { name: validated.value.name, path: target, scope: input.scope, overwritten: exists }
}

/** Reads, validates, and saves a skill from a local `.md` file or an `https://` URL. */
export async function installSkillFromSource(input: {
  readonly source: string
  readonly scope: SkillScope
  readonly force: boolean
  readonly globalConfig: string
  readonly projectDirectory: string
}): Promise<InstallResult> {
  const loaded = await readSkillSource(input.source)
  return installSkill({
    content: loaded.content,
    fallbackName: loaded.fallbackName,
    scope: input.scope,
    force: input.force,
    globalConfig: input.globalConfig,
    projectDirectory: input.projectDirectory,
  })
}

/** Removes an installed `<name>.md` or `<name>/SKILL.md` skill from the global or project skills directory. */
export async function removeSkill(input: {
  readonly name: string
  readonly scope: SkillScope
  readonly globalConfig: string
  readonly projectDirectory: string
}): Promise<{ readonly name: string; readonly path: string; readonly scope: SkillScope }> {
  const name = input.name.trim()
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid skill name "${input.name}": use 1-48 lowercase letters, digits, "-" or "_"`)
  }
  const directory = skillInstallDirectory(input)
  const targetFile = path.join(directory, `${name}.md`)
  const fileExists = await stat(targetFile).then(
    (info) => info.isFile(),
    () => false,
  )
  if (fileExists) {
    await unlink(targetFile)
    return { name, path: targetFile, scope: input.scope }
  }
  const targetDir = path.join(directory, name)
  const dirSkillExists = await stat(path.join(targetDir, "SKILL.md")).then(
    (info) => info.isFile(),
    () => false,
  )
  if (dirSkillExists) {
    await rm(targetDir, { recursive: true, force: true })
    return { name, path: targetDir, scope: input.scope }
  }
  throw new Error(`Skill "${name}" is not installed in ${directory}`)
}

/** Lists installed and automatically discovered skills in precedence order. */
export async function listSkills(input: {
  readonly globalConfig: string
  readonly projectDirectory: string
  readonly home?: string
}): Promise<SkillEntry[]> {
  const home = input.home ?? os.homedir()
  const sources: Array<{ source: SkillSourceKind; directory: string }> = [
    { source: "project .openmi", directory: path.join(input.projectDirectory, ".openmi", "skills") },
    { source: "project .claude", directory: path.join(input.projectDirectory, ".claude", "skills") },
    { source: "project .agents", directory: path.join(input.projectDirectory, ".agents", "skills") },
    { source: "global Openmi", directory: path.join(input.globalConfig, "skills") },
    { source: "global Claude", directory: path.join(home, ".claude", "skills") },
    { source: "global .agents", directory: path.join(home, ".agents", "skills") },
  ]
  const seen = new Set<string>()
  const entries: SkillEntry[] = []
  for (const { source, directory } of sources) {
    for (const skill of await scanDirectory(directory)) {
      if (seen.has(skill.id)) continue
      seen.add(skill.id)
      entries.push({ ...skill, source })
    }
  }
  return entries
}

async function scanDirectory(directory: string): Promise<Omit<SkillEntry, "source">[]> {
  const files: string[] = []
  const queue = [{ directory, depth: 0 }]
  for (const item of queue) {
    const entries = await readdir(item.directory, { withFileTypes: true }).catch(() => undefined)
    if (!entries) continue
    const children = await Promise.all(
      entries
        .filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules")
        .map(async (entry) => {
          const target = path.join(item.directory, entry.name)
          if (entry.isSymbolicLink()) {
            const info = await stat(target).catch(() => undefined)
            return { name: entry.name, path: target, file: !!info?.isFile(), dir: !!info?.isDirectory() }
          }
          return { name: entry.name, path: target, file: entry.isFile(), dir: entry.isDirectory() }
        }),
    )
    const skill = children.find((child) => child.file && child.name === "SKILL.md")
    if (skill) {
      files.push(skill.path)
      continue
    }
    if (item.depth === 0) {
      files.push(...children.filter((child) => child.file && child.name.toLowerCase().endsWith(".md")).map((child) => child.path))
    }
    if (item.depth < 6) {
      queue.push(...children.filter((child) => child.dir).map((child) => ({ directory: child.path, depth: item.depth + 1 })))
    }
  }
  const entries: Omit<SkillEntry, "source">[] = []
  for (const filepath of files.toSorted()) {
    const content = await readFile(filepath, fileEncoding).catch(() => undefined)
    if (!content) continue
    const frontmatter = parseFrontmatter(content)
    if (!frontmatter) continue
    const id =
      path.dirname(filepath) === directory && path.basename(filepath) !== "SKILL.md"
        ? path.basename(filepath, ".md")
        : path.basename(path.dirname(filepath))
    const name =
      typeof frontmatter.data.name === "string" && frontmatter.data.name.trim() ? frontmatter.data.name.trim() : id
    const description = typeof frontmatter.data.description === "string" ? frontmatter.data.description.replace(/\s+/g, " ").trim() : ""
    entries.push({ id, name, description, path: filepath, directory: path.dirname(filepath) })
  }
  return entries
}

/** Global Openmi config directory the way the CLI resolves it. */
export function globalConfigDirectory(home: string) {
  const base = process.env.OPENMI_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "openmi")
  return base
}
