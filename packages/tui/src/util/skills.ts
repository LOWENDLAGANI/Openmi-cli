import path from "node:path"
import { Skills } from "@opencode/util/skills"
import type { TuiPaths } from "../context/runtime"

export type SkillCommand =
  | { readonly action: "open" }
  | { readonly action: "reload" }
  | { readonly action: "install"; readonly source: string; readonly project: boolean; readonly force: boolean }
  | { readonly action: "remove"; readonly name: string; readonly project: boolean }
  | { readonly action: "error"; readonly message: string }

/** Parses `/skills` arguments: no arguments opens the picker; install/remove/reload manage files. */
export function parseSkillsCommand(input: string | undefined): SkillCommand {
  const tokens = tokenize(input ?? "")
  if (tokens.length === 0) return { action: "open" }
  const action = tokens[0]!.toLowerCase()
  if (action === "reload") return { action: "reload" }
  if (action === "install") {
    const flags = new Set<string>()
    const positional: string[] = []
    for (const token of tokens.slice(1)) {
      if (token === "--project") flags.add("project")
      else if (token === "--force" || token === "-f") flags.add("force")
      else if (token === "--global") flags.delete("project")
      else if (token.startsWith("--")) return { action: "error", message: `Unknown option: ${token}` }
      else positional.push(token)
    }
    if (positional.length !== 1) {
      return { action: "error", message: "Usage: /skills install <file-or-url> [--project] [--force]" }
    }
    return { action: "install", source: positional[0]!, project: flags.has("project"), force: flags.has("force") }
  }
  if (action === "remove" || action === "rm" || action === "delete") {
    const flags = new Set<string>()
    const positional: string[] = []
    for (const token of tokens.slice(1)) {
      if (token === "--project") flags.add("project")
      else if (token === "--global") flags.delete("project")
      else if (token.startsWith("--")) return { action: "error", message: `Unknown option: ${token}` }
      else positional.push(token)
    }
    if (positional.length !== 1) return { action: "error", message: "Usage: /skills remove <name> [--project]" }
    return { action: "remove", name: positional[0]!, project: flags.has("project") }
  }
  return { action: "error", message: "Usage: /skills [install <file-or-url> [--project] [--force] | remove <name> [--project] | reload]" }
}

function tokenize(input: string) {
  const tokens: string[] = []
  let current = ""
  let quote: string | undefined
  for (let index = 0; index < input.length; index++) {
    const char = input[index]!
    if (quote) {
      if (char === quote) {
        quote = undefined
        continue
      }
      current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) tokens.push(current)
      current = ""
      continue
    }
    current += char
  }
  if (current) tokens.push(current)
  return tokens
}

export function globalConfigDir(paths: TuiPaths) {
  return paths.config ?? Skills.globalConfigDirectory(paths.home)
}

export function resolveSkillTarget(input: {
  readonly paths: TuiPaths
  readonly projectDirectory: string
  readonly source: string
}) {
  const expanded =
    input.source === "~"
      ? input.paths.home
      : input.source.startsWith("~/")
        ? path.join(input.paths.home, input.source.slice(2))
        : input.source
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(expanded) || path.isAbsolute(expanded)) return expanded
  return path.resolve(input.projectDirectory, expanded)
}
