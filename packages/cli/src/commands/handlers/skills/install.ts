import { EOL } from "node:os"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { Skills } from "@opencode/util/skills"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"

export default Runtime.handler(
  Commands.commands.skills.commands.install,
  Effect.fn("cli.skills.install")(function* (input) {
    const global = yield* Global.Service
    const result = yield* Effect.tryPromise({
      try: () =>
        Skills.installSkillFromSource({
          source: input.source,
          scope: input.project ? "project" : "global",
          force: input.force,
          globalConfig: global.config,
          projectDirectory: process.cwd(),
        }),
      catch: (cause) => new Error(errorMessage(cause)),
    })
    process.stdout.write(
      `Installed skill "${result.name}" to ${result.path}${result.overwritten ? " (replaced)" : ""}${EOL}`,
    )
  }),
)
