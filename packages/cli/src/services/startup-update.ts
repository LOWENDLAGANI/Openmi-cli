export * as StartupUpdate from "./startup-update"

import { spawn } from "node:child_process"
import path from "node:path"
import { Duration, Effect } from "effect"
import { OPENMI_LOCAL, OPENMI_VERSION } from "../version"
import { Updater } from "./updater"

const SKIP_COMMANDS = new Set(["serve", "service", "upgrade", "update", "uninstall", "acp", "api", "debug"])
const SKIP_FLAGS = new Set(["--version", "-v", "--help", "-h", "--completions"])
const CHECK_TIMEOUT = Duration.seconds(4)

export function shouldCheck(args: readonly string[]): boolean {
  if (OPENMI_LOCAL) return false
  if (["1", "true"].includes(process.env.OPENMI_DISABLE_AUTOUPDATE?.toLowerCase() ?? "")) return false
  if (process.env.OPENMI_AUTOUPDATE_REEXEC === "1") return false
  if (args.some((arg) => SKIP_FLAGS.has(arg))) return false
  const firstCommand = args.find((arg) => !arg.startsWith("-"))
  if (firstCommand && SKIP_COMMANDS.has(firstCommand)) return false
  return true
}

/**
 * Checks for a newer Openmi release before launching the CLI. When an update is available,
 * installs it automatically and re-execs the updated binary with the original arguments.
 * Returns `true` when the updated binary was launched and the current process should exit.
 */
export const ensureUpToDate = Effect.fn("cli.startup-update")(function* (args: readonly string[]) {
  if (!shouldCheck(args)) return false
  const updater = yield* Updater.Service
  const policy = yield* updater.policy().pipe(Effect.orElseSucceed(() => "auto" as const))
  if (policy === "disable") return false

  const result = yield* updater.check().pipe(
    Effect.timeoutOption(CHECK_TIMEOUT),
    Effect.catch((error) =>
      Effect.logWarning("startup update check failed", { error }).pipe(Effect.as(undefined)),
    ),
  )
  if (!result || result._tag !== "Some") return false
  const check = result.value
  if (!check || check.type !== "available") return false

  process.stderr.write(`Updating Openmi v${OPENMI_VERSION} -> v${check.version}...\n`)
  const applied = yield* updater.apply(check.version).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Effect.logWarning("startup auto-update failed", { version: check.version, error }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            process.stderr.write(`Could not auto-update to v${check.version}; continuing with v${OPENMI_VERSION}.\n`)
          }),
        ),
        Effect.as(false),
      ),
    ),
  )
  if (!applied) return false

  process.stderr.write(`Updated Openmi to v${check.version}. Launching...\n`)
  const runtime = path.basename(process.execPath).toLowerCase()
  const reexecArgs = ["bun", "bun.exe", "node", "node.exe"].includes(runtime) ? process.argv.slice(1) : args
  const code = yield* Effect.promise(() => reexec(process.execPath, reexecArgs))
  process.exitCode = code
  return true
})

function reexec(executable: string, argv: readonly string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(executable, [...argv], {
      stdio: "inherit",
      env: { ...process.env, OPENMI_AUTOUPDATE_REEXEC: "1" },
    })
    child.on("error", () => resolve(1))
    child.on("exit", (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal)
        resolve(1)
        return
      }
      resolve(code ?? 0)
    })
  })
}
