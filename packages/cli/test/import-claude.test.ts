import { expect, test } from "bun:test"
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { applyClaudeImport, buildClaudeImportPlan, translateClaudeHooks } from "../src/commands/handlers/import-claude"
import { tmpdir } from "./fixture/tmpdir"

test("translates nested Claude hooks into flat Openmi hook entries", () => {
  const warnings: string[] = []
  expect(
    translateClaudeHooks(
      {
        PreToolUse: [
          {
            matcher: "Edit|Write",
            hooks: [
              { type: "command", command: "./scripts/check.sh", timeout: 10 },
              { type: "command", command: "./scripts/format.sh" },
            ],
          },
          { matcher: "Bash", command: "./scripts/allow.sh" },
        ],
        PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./scripts/log.sh", timeout: 2 }] }],
        UnknownEvent: [{ command: "echo nope" }],
      },
      warnings,
    ),
  ).toEqual({
    PreToolUse: [
      { matcher: "edit_file|write_file", command: "./scripts/check.sh", timeout_ms: 10000 },
      { matcher: "edit_file|write_file", command: "./scripts/format.sh" },
      { matcher: "run_command", command: "./scripts/allow.sh" },
    ],
    PostToolUse: [{ matcher: "run_command", command: "./scripts/log.sh", timeout_ms: 2000 }],
  })
  expect(warnings).toEqual([])
})

test("builds and applies a Claude Code import with backup, merges, skips, and force", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  const claude = path.join(project, ".claude")
  await mkdir(path.join(claude, "commands", "git"), { recursive: true })
  await mkdir(path.join(claude, "skills", "lint"), { recursive: true })
  await mkdir(path.join(claude, "agents"), { recursive: true })
  await writeFile(path.join(claude, "commands", "review.md"), "Review $ARGUMENTS\n")
  await writeFile(path.join(claude, "commands", "git", "commit.md"), "Write a commit message\n")
  await writeFile(path.join(claude, "skills", "lint", "SKILL.md"), "---\nname: lint\ndescription: Lint code\n---\nRun lint\n")
  await writeFile(path.join(claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews\n---\nReview\n")
  await writeFile(
    path.join(claude, "settings.json"),
    JSON.stringify({
      permissions: {
        allow: ["Bash(npm run test:*)", "Read"],
        ask: ["Edit"],
        deny: ["Bash(rm -rf:*)"],
      },
      hooks: {
        PreToolUse: [
          {
            matcher: "Edit|Write",
            hooks: [{ type: "command", command: "./scripts/check.sh", timeout: 10 }],
          },
        ],
      },
    }),
  )
  await writeFile(
    path.join(claude, "settings.local.json"),
    JSON.stringify({
      permissions: { allow: ["mcp__github__create_issue"] },
      hooks: {
        PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./scripts/log.sh" }] }],
      },
    }),
  )
  await writeFile(
    path.join(project, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { TOKEN: "x" } },
        docs: { url: "https://example.com/mcp" },
      },
    }),
  )

  const dry = await buildClaudeImportPlan(project, false)
  await expect(stat(path.join(project, ".openmi"))).rejects.toThrow()
  expect(dry.files.map((file) => [file.source, file.target, file.status])).toEqual([
    [".claude/commands/git/commit.md", ".openmi/skills/git-commit.md", "copy"],
    [".claude/commands/review.md", ".openmi/skills/review.md", "copy"],
    [".claude/skills/lint/SKILL.md", ".openmi/skills/lint/SKILL.md", "copy"],
    [".claude/agents/reviewer.md", ".openmi/agents/reviewer.md", "copy"],
  ])
  expect(dry.settings?.content.permissions).toEqual([
    { action: "shell", resource: "npm run test*", effect: "allow" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "github_create_issue", resource: "*", effect: "allow" },
    { action: "edit", resource: "*", effect: "ask" },
    { action: "shell", resource: "rm -rf*", effect: "deny" },
  ])
  expect(dry.settings?.content.PreToolUse).toEqual([
    { matcher: "edit_file|write_file", command: "./scripts/check.sh", timeout_ms: 10000 },
  ])
  expect(dry.settings?.content.PostToolUse).toEqual([{ matcher: "run_command", command: "./scripts/log.sh" }])
  expect(dry.mcp?.content.mcpServers).toEqual({
    github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { TOKEN: "x" } },
    docs: { url: "https://example.com/mcp" },
  })

  // Pre-existing project files are backed up and skipped unless forced.
  await mkdir(path.join(project, ".openmi", "skills"), { recursive: true })
  await writeFile(path.join(project, ".openmi", "skills", "review.md"), "old review")
  const plan = await buildClaudeImportPlan(project, false)
  expect(plan.files.find((file) => file.target === ".openmi/skills/review.md")?.status).toBe("skip")
  const applied = await applyClaudeImport(plan, false)
  expect(applied.backup).toStartWith(".openmi/backups/import-claude-")
  expect(applied.skipped).toBeGreaterThan(0)
  expect(await readFile(path.join(project, ".openmi", "skills", "review.md"), "utf8")).toBe("old review")
  const backupEntries = await readdir(path.join(project, applied.backup!))
  expect(backupEntries).toContain("skills")
  expect(await readFile(path.join(project, applied.backup!, "skills", "review.md"), "utf8")).toBe("old review")

  const settings = JSON.parse(await readFile(path.join(project, ".openmi", "settings.json"), "utf8"))
  expect(settings.permissions).toContainEqual({ action: "shell", resource: "npm run test*", effect: "allow" })
  expect(settings.PreToolUse).toHaveLength(1)
  const mcp = JSON.parse(await readFile(path.join(project, ".openmi", "mcp.json"), "utf8"))
  expect(Object.keys(mcp.mcpServers).sort()).toEqual(["docs", "github"])

  // Existing MCP names and settings merge without duplicates on a second import.
  const again = await buildClaudeImportPlan(project, false)
  expect(again.mcp?.added).toEqual([])
  expect(again.mcp?.skipped.sort()).toEqual(["docs", "github"])
  expect(again.settings?.content.permissions).toHaveLength(5)
  expect(again.settings?.content.PreToolUse).toHaveLength(1)

  const forced = await buildClaudeImportPlan(project, true)
  const forcedApply = await applyClaudeImport(forced, true)
  expect(forcedApply.overwritten).toBeGreaterThan(0)
  expect(await readFile(path.join(project, ".openmi", "skills", "review.md"), "utf8")).toBe("Review $ARGUMENTS\n")
})

test("CLI dry run prints the plan and changes nothing", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  await mkdir(path.join(project, ".claude", "commands"), { recursive: true })
  await writeFile(path.join(project, ".claude", "commands", "review.md"), "Review $ARGUMENTS\n")
  const cliRoot = path.join(import.meta.dir, "..")
  const preload = fileURLToPath(import.meta.resolve("@opentui/solid/preload"))
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      preload,
      "run",
      path.join(cliRoot, "src/index.ts"),
      "import-claude",
      "--dry-run",
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: path.join(root.path, "config"),
        XDG_DATA_HOME: path.join(root.path, "data"),
        XDG_CACHE_HOME: path.join(root.path, "cache"),
        XDG_STATE_HOME: path.join(root.path, "state"),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
  expect(stdout).toContain("copy .claude/commands/review.md -> .openmi/skills/review.md")
  expect(stdout).toContain("Dry run: nothing was changed.")
  await expect(stat(path.join(project, ".openmi"))).rejects.toThrow()
})
