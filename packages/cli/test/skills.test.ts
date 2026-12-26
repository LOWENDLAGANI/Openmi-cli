import { expect, test } from "bun:test"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Skills } from "@opencode/util/skills"
import { tmpdir } from "./fixture/tmpdir"

const skill = `---
name: review
description: Review recent git changes for bugs
allowed-tools: [read_file, grep, glob]
---
Inspect the current diff for $ARGUMENTS and report issues.
`

const cliRoot = path.join(import.meta.dir, "..")
const preload = fileURLToPath(import.meta.resolve("@opentui/solid/preload"))

async function cli(args: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(
    [process.execPath, "--preload", preload, "run", path.join(cliRoot, "src/index.ts"), ...args],
    {
      cwd,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

test("skills install, list, and remove across global, project, and subdirectory scopes", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  const config = path.join(root.path, "config")
  const home = path.join(root.path, "home")
  await mkdir(project, { recursive: true })
  const source = path.join(root.path, "review.md")
  await writeFile(source, skill)

  const installed = await Skills.installSkillFromSource({
    source,
    scope: "project",
    force: false,
    globalConfig: config,
    projectDirectory: project,
  })
  expect(installed).toMatchObject({ name: "review", scope: "project", overwritten: false })
  expect(await readFile(path.join(project, ".openmi", "skills", "review.md"), "utf8")).toBe(skill)

  await expect(
    Skills.installSkillFromSource({
      source,
      scope: "project",
      force: false,
      globalConfig: config,
      projectDirectory: project,
    }),
  ).rejects.toThrow(/already exists.*--force/)

  const replaced = await Skills.installSkillFromSource({
    source,
    scope: "project",
    force: true,
    globalConfig: config,
    projectDirectory: project,
  })
  expect(replaced.overwritten).toBe(true)

  await Skills.installSkillFromSource({
    source,
    scope: "global",
    force: false,
    globalConfig: config,
    projectDirectory: project,
  })
  expect(await stat(path.join(config, "skills", "review.md"))).toBeTruthy()

  const listed = await Skills.listSkills({ globalConfig: config, projectDirectory: project, home })
  expect(listed).toEqual([
    expect.objectContaining({
      id: "review",
      source: "project .openmi",
      description: "Review recent git changes for bugs",
    }),
  ])

  await Skills.removeSkill({ name: "review", scope: "project", globalConfig: config, projectDirectory: project })
  await expect(stat(path.join(project, ".openmi", "skills", "review.md"))).rejects.toThrow()

  const listedAfter = await Skills.listSkills({ globalConfig: config, projectDirectory: project, home })
  expect(listedAfter).toEqual([expect.objectContaining({ id: "review", source: "global Openmi" })])

  // Subdirectory skills (<name>/SKILL.md) can also be listed and removed cleanly.
  await mkdir(path.join(project, ".openmi", "skills", "lint"), { recursive: true })
  await writeFile(
    path.join(project, ".openmi", "skills", "lint", "SKILL.md"),
    "---\nname: lint\ndescription: Run project linter\n---\nRun lint\n",
  )
  const withSubdir = await Skills.listSkills({ globalConfig: config, projectDirectory: project, home })
  expect(withSubdir.map((entry) => entry.id)).toContain("lint")
  await Skills.removeSkill({ name: "lint", scope: "project", globalConfig: config, projectDirectory: project })
  await expect(stat(path.join(project, ".openmi", "skills", "lint"))).rejects.toThrow()
})

test("skills install validates names, descriptions, size, and source type without executing anything", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  const config = path.join(root.path, "config")
  await mkdir(project, { recursive: true })
  const write = async (name: string, content: string) => {
    const file = path.join(root.path, name)
    await writeFile(file, content)
    return file
  }
  const install = (source: string) =>
    Skills.installSkillFromSource({
      source,
      scope: "global",
      force: false,
      globalConfig: config,
      projectDirectory: project,
    })

  const badName = await write("bad-name.md", "---\nname: Bad Name\ndescription: Fine\n---\nbody\n")
  await expect(install(badName)).rejects.toThrow("Invalid skill name")

  const noDescription = await write("nodesc.md", "---\nname: nodesc\n---\nbody\n")
  await expect(install(noDescription)).rejects.toThrow("description is required")

  const noFrontmatter = await write("plain.md", "# Just markdown\n")
  await expect(install(noFrontmatter)).rejects.toThrow("frontmatter")

  const longDescription = await write("long.md", `---\nname: long\ndescription: ${"x".repeat(201)}\n---\nbody\n`)
  await expect(install(longDescription)).rejects.toThrow("too long")

  const huge = await write("huge.md", `---\nname: huge\ndescription: Huge\n---\n${"x".repeat(65 * 1024)}\n`)
  await expect(install(huge)).rejects.toThrow("too large")

  const wrongExtension = await write("notes.txt", skill)
  await expect(install(wrongExtension)).rejects.toThrow(".md")

  await expect(install("http://example.com/review.md")).rejects.toThrow("https://")

  const defaultName = await write("default-name.md", "---\ndescription: Uses the filename stem\n---\nbody\n")
  const installed = await install(defaultName)
  expect(installed.name).toBe("default-name")
  expect(await stat(path.join(config, "skills", "default-name.md"))).toBeTruthy()
})

test("CLI skills install, list, and remove end-to-end", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  const config = path.join(root.path, "config")
  await mkdir(project, { recursive: true })
  const source = path.join(root.path, "review.md")
  await writeFile(source, skill)
  const env = {
    OPENMI_CONFIG_DIR: config,
    XDG_DATA_HOME: path.join(root.path, "data"),
    XDG_CACHE_HOME: path.join(root.path, "cache"),
    XDG_STATE_HOME: path.join(root.path, "state"),
  }

  const installed = await cli(["skills", "install", source, "--project"], project, env)
  expect({ exitCode: installed.exitCode, stderr: installed.stderr }).toEqual({ exitCode: 0, stderr: "" })
  expect(installed.stdout).toContain('Installed skill "review"')

  const listed = await cli(["skills", "list"], project, env)
  expect({ exitCode: listed.exitCode, stderr: listed.stderr }).toEqual({ exitCode: 0, stderr: "" })
  expect(listed.stdout).toContain("review")
  expect(listed.stdout).toContain("project .openmi")

  const removed = await cli(["skills", "remove", "review", "--project"], project, env)
  expect({ exitCode: removed.exitCode, stderr: removed.stderr }).toEqual({ exitCode: 0, stderr: "" })
  expect(removed.stdout).toContain('Removed skill "review"')
})
