import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Duration, Effect, Exit, Layer } from "effect"
import { Config } from "@opencode/core/config"
import { ConfigCompat } from "@opencode/core/config/compat"
import { ConfigShellHooksPlugin } from "@opencode/core/config/plugin/shell-hooks"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { AbsolutePath } from "@opencode/core/schema"
import { ShellSelect } from "@opencode/core/shell/select"
import { WellKnown } from "@opencode/core/wellknown"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { ClaudeCompat } from "@opencode/util/claude-compat"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "../plugin/fixture"

const it = testEffect(Layer.empty)

function configLayer(directory: string, globalDirectory: string) {
  const locationLayer = Layer.succeed(
    Location.Service,
    Location.Service.of(
      location({ directory: AbsolutePath.make(directory) }, { projectDirectory: AbsolutePath.make(directory) }),
    ),
  )
  return AppNodeBuilder.build(LayerNode.group([Config.node, Bus.node]), [
    Config.node.replace(Config.configured({ system: false, debounce: Duration.millis(5) })),
    Location.node.replace(locationLayer),
    Global.node.replace(Global.layerWith({ config: globalDirectory, home: path.join(globalDirectory, "home") })),
    Credential.node.replace(emptyCredentialNode),
    WellKnown.node.replace(emptyWellknownNode),
    Watcher.node.replace(Watcher.testLayer),
  ])
}

describe("ConfigCompat", () => {
  test("normalizes Claude-style settings permissions and native rules", () => {
    const result = ConfigCompat.normalizeSettings({
      permissions: {
        allow: ["Bash(git status:*)", "Read", "mcp__github__list_issues"],
        ask: ["Edit"],
        deny: ["Bash(rm -rf:*)"],
      },
      PreToolUse: [{ matcher: "run_command", command: "echo ok" }],
    })
    expect(result.type).toBe("normalized")
    if (result.type !== "normalized") return
    expect(result.encoded.permissions).toEqual([
      { action: "shell", resource: "git status*", effect: "allow" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "github_list_issues", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "ask" },
      { action: "shell", resource: "rm -rf*", effect: "deny" },
    ])
  })

  test("normalizes Claude-style .mcp.json servers into native MCP config", () => {
    const result = ConfigCompat.normalizeMcp({
      mcpServers: {
        local: { command: "npx", args: ["-y", "demo"], env: { FOO: "bar" } },
        remote: { url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
      },
    })
    expect(result.type).toBe("normalized")
    if (result.type !== "normalized") return
    expect(result.encoded.mcp).toEqual({
      servers: {
        local: { type: "local", command: ["npx", "-y", "demo"], environment: { FOO: "bar" } },
        remote: { type: "remote", url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
      },
    })
  })

  test("matches hook matchers across Openmi native names and Claude/legacy aliases", () => {
    expect(ClaudeCompat.matchesHookMatcher(undefined, "shell")).toBe(true)
    expect(ClaudeCompat.matchesHookMatcher("*", "shell")).toBe(true)
    expect(ClaudeCompat.matchesHookMatcher("run_command", "shell")).toBe(true)
    expect(ClaudeCompat.matchesHookMatcher("Bash", "shell")).toBe(true)
    expect(ClaudeCompat.matchesHookMatcher("shell", "shell")).toBe(true)
    expect(ClaudeCompat.matchesHookMatcher("edit_file|write_file", "edit")).toBe(true)
    expect(ClaudeCompat.matchesHookMatcher("edit_file|write_file", "write")).toBe(true)
    expect(ClaudeCompat.matchesHookMatcher("edit_file|write_file", "read")).toBe(false)
    expect(ClaudeCompat.matchesHookMatcher("mcp__github__.*", "github_create_issue")).toBe(true)
  })

  it.live("loads .openmi/settings.json, .mcp.json, and .openmi/mcp.json in precedence order", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) => {
        const global = path.join(tmp.path, "global")
        const project = path.join(tmp.path, "project")
        return Effect.promise(async () => {
          await fs.mkdir(path.join(project, ".openmi"), { recursive: true })
          await fs.writeFile(
            path.join(project, ".mcp.json"),
            JSON.stringify({
              mcpServers: {
                shared: { url: "https://from-root.example/mcp" },
                rootOnly: { url: "https://root-only.example/mcp" },
              },
            }),
          )
          await fs.writeFile(
            path.join(project, ".openmi", "mcp.json"),
            JSON.stringify({
              mcpServers: {
                shared: { url: "https://from-openmi.example/mcp" },
              },
            }),
          )
          await fs.writeFile(
            path.join(project, ".openmi", "settings.json"),
            JSON.stringify({
              permissions: { allow: ["Bash(bun test:*)"], deny: ["Bash(rm -rf:*)"] },
            }),
          )
        }).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const config = yield* Config.Service
              const entries = yield* config.entries()
              const documents = entries.filter((entry) => entry.type === "document")
              const sharedUrls = documents.flatMap((entry) => {
                const server = entry.info.mcp?.servers?.shared
                return server?.type === "remote" ? [server.url] : []
              })
              const rootOnly = documents.find((entry) => entry.info.mcp?.servers?.rootOnly)?.info.mcp?.servers?.rootOnly
              const permissions = documents.flatMap((entry) => entry.info.permissions ?? [])
              expect(sharedUrls).toEqual(["https://from-root.example/mcp", "https://from-openmi.example/mcp"])
              expect(rootOnly).toMatchObject({ url: "https://root-only.example/mcp" })
              expect(permissions).toContainEqual({ action: "shell", resource: "bun test*", effect: "allow" })
              expect(permissions).toContainEqual({ action: "shell", resource: "rm -rf*", effect: "deny" })
            }).pipe(Effect.provide(configLayer(project, global))),
          ),
        )
      }),
    ),
  )
})

describe("ConfigShellHooksPlugin", () => {
  it.live("runs PreToolUse, PostToolUse, PermissionRequest, and UserPromptSubmit hooks from .openmi/settings.json", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) => {
        const project = path.join(tmp.path, "project")
        const marker = path.join(project, "post-hook.txt")
        return Effect.promise(async () => {
          await fs.mkdir(path.join(project, ".openmi"), { recursive: true })
          await fs.writeFile(
            path.join(project, "pre.js"),
            [
              'const fs = require("node:fs");',
              'const data = JSON.parse(fs.readFileSync(0, "utf8"));',
              'if (String(data.tool_input?.command || "").includes("forbidden")) {',
              '  process.stderr.write("blocked by policy");',
              "  process.exit(2);",
              "}",
            ].join("\n"),
          )
          await fs.writeFile(
            path.join(project, "post.js"),
            [
              'const fs = require("node:fs");',
              'const data = JSON.parse(fs.readFileSync(0, "utf8"));',
              `fs.writeFileSync(${JSON.stringify(marker)}, data.tool_name);`,
            ].join("\n"),
          )
          await fs.writeFile(
            path.join(project, "perm.js"),
            'process.stdout.write(JSON.stringify({ decision: "deny", reason: "hook denied" }));',
          )
          await fs.writeFile(
            path.join(project, "prompt.js"),
            'process.stdout.write(JSON.stringify({ additionalContext: "extra rule" }));',
          )
          await fs.writeFile(
            path.join(project, ".openmi", "settings.json"),
            JSON.stringify({
              PreToolUse: [{ matcher: "run_command", command: "bun ./pre.js" }],
              PostToolUse: [{ matcher: "edit_file|write_file", command: "bun ./post.js" }],
              PermissionRequest: [{ matcher: "shell", command: "bun ./perm.js" }],
              UserPromptSubmit: [{ command: "bun ./prompt.js" }],
            }),
          )
        }).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const plugins = yield* Plugin.Service
              const hooks = yield* PluginHooks.Service
              const pluginHost = yield* PluginHost.make(plugins, "test")
              yield* ConfigShellHooksPlugin.Plugin.effect(pluginHost)

              const base = {
                codemode: false,
                sessionID: Session.ID.make("ses_hook"),
                agent: Agent.ID.make("build"),
                messageID: SessionMessage.ID.make("msg_hook"),
                id: Tool.CallID.make("call_1"),
              }

              // Allowed command passes PreToolUse.
              yield* hooks.trigger("tool", "execute.before", {
                ...base,
                tool: "shell",
                input: { command: "echo hi" },
              })

              // Forbidden command is blocked with Tool.Error via exit code 2.
              const blocked = yield* Effect.exit(
                hooks.trigger("tool", "execute.before", {
                  ...base,
                  tool: "shell",
                  input: { command: "forbidden" },
                }),
              )
              expect(Exit.isFailure(blocked)).toBe(true)
              if (Exit.isFailure(blocked)) {
                expect(String(blocked.cause)).toContain("blocked by policy")
              }

              // PostToolUse runs for matched alias edit_file -> edit.
              yield* hooks.trigger("tool", "execute.after", {
                ...base,
                tool: "edit",
                input: { filePath: "a.ts" },
                status: "completed",
                result: { content: [{ type: "text", text: "ok" }] },
              })
              expect(yield* Effect.promise(() => fs.readFile(marker, "utf8"))).toBe("edit")

              // PermissionRequest can override effect to deny with a reason.
              const evaluated = yield* hooks.trigger("permission", "evaluate", {
                sessionID: base.sessionID,
                agent: base.agent,
                action: "shell",
                resources: ["echo hi"],
                effect: "ask",
              })
              expect(evaluated.effect).toBe("deny")
              expect(evaluated.message).toBe("hook denied")

              // UserPromptSubmit appends additionalContext.
              const prompted = yield* hooks.trigger("session", "prompt", {
                sessionID: base.sessionID,
                messageID: base.messageID,
                prompt: { text: "fix bug" },
                delivery: "steer",
              })
              expect(prompted.prompt.text).toBe("fix bug\n\nextra rule")
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  makePluginTestLayer(undefined, undefined, [
                    Location.node.replace(
                      Layer.succeed(
                        Location.Service,
                        Location.Service.of(
                          location(
                            { directory: AbsolutePath.make(project) },
                            { projectDirectory: AbsolutePath.make(project) },
                          ),
                        ),
                      ),
                    ),
                    Config.node.replace(Config.configured({ system: false, debounce: Duration.millis(5) })),
                    Global.node.replace(
                      Global.layerWith({ config: path.join(tmp.path, "global"), home: path.join(tmp.path, "home") }),
                    ),
                    Credential.node.replace(emptyCredentialNode),
                    WellKnown.node.replace(emptyWellknownNode),
                  ]),
                  configLayer(project, path.join(tmp.path, "global")),
                  AppNodeBuilder.build(ShellSelect.node, [
                    Config.node.replace(Config.testLayer()),
                    Location.node.replace(
                      Layer.succeed(
                        Location.Service,
                        Location.Service.of(
                          location(
                            { directory: AbsolutePath.make(project) },
                            { projectDirectory: AbsolutePath.make(project) },
                          ),
                        ),
                      ),
                    ),
                  ]),
                ),
              ),
            ),
          ),
        )
      }),
    ),
  )
})
