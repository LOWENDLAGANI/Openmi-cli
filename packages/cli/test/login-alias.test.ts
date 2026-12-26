import { NodeServices } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Console, Effect, Option, Stdio } from "effect"
import { Commands, Server } from "../src/commands/commands"
import { Runtime } from "../src/framework/runtime"

test("Openmi Cloud auth commands are exposed at root alongside auth login", async () => {
  const [root, login, logout, whoami, credits, auth] = await Promise.all([
    run(["--help"]),
    run(["login", "--help"]),
    run(["logout", "--help"]),
    run(["whoami", "--help"]),
    run(["credits", "--help"]),
    run(["auth", "login", "--help"]),
  ])

  expect(root.help).toMatch(/^\s+auth\s/m)
  expect(root.help).toMatch(/^\s+login\s+Sign in to Openmi Cloud/m)
  expect(root.help).toMatch(/^\s+logout\s+Sign out of Openmi Cloud/m)
  expect(root.help).toMatch(/^\s+whoami\s+Show the signed-in Openmi account/m)
  expect(root.help).toMatch(/^\s+credits\s+Show your Openmi Cloud plan and credit balance/m)
  expect(login.help).toContain("--no-browser")
  expect(logout.help).toContain("Sign out of Openmi Cloud")
  expect(whoami.help).toContain("Show the signed-in Openmi account")
  expect(credits.help).toContain("--json")
  expect(auth.help).toContain("openmi auth login [flags] [<target>]")
})

test("login and auth login parse their own distinct flags", async () => {
  const url = "http://127.0.0.1:4096"
  const [login, auth] = await Promise.all([
    run(["login", "--no-browser"]),
    run(["auth", "login", "openai", "--method", "api", "--answer", "key=value", "--server", url]),
  ])

  expect(login.calls).toEqual([{ command: "login", input: { noBrowser: true }, server: Option.none() }])
  expect(auth.calls).toEqual([
    {
      command: "auth login",
      input: { target: Option.some("openai"), method: Option.some("api"), answer: ["key=value"] },
      server: Option.some(url),
    },
  ])
})

async function run(args: ReadonlyArray<string>) {
  const pages: string[] = []
  const calls: Array<{ command: string; input: unknown; server: unknown }> = []
  const capture = (command: string) => async () => ({
    default: (input: unknown) =>
      Effect.gen(function* () {
        calls.push({ command, input, server: yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten)) })
      }),
  })
  await Effect.runPromise(
    Runtime.run(
      Commands,
      [
        { spec: Commands.commands.login.spec, load: capture("login") },
        { spec: Commands.commands.logout.spec, load: capture("logout") },
        { spec: Commands.commands.whoami.spec, load: capture("whoami") },
        { spec: Commands.commands.credits.spec, load: capture("credits") },
        { spec: Commands.commands.auth.commands.login.spec, load: capture("auth login") },
      ],
      { version: "test" },
    ).pipe(
      Effect.provideService(
        Console.Console,
        Object.assign(Object.create(console), { log: (page: string) => pages.push(page) }),
      ),
      Effect.provide(Stdio.layerTest({ args: Effect.succeed(args) })),
      Effect.provide(NodeServices.layer),
    ),
  )
  return { help: pages.join("\n"), calls }
}
