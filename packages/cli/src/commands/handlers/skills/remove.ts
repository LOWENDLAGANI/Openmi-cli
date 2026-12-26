import { EOL } from "node:os"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { Skills } from "@opencode/util/skills"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"

export default Runtime.handler(
  Commands.commands.skills.commands.remove,
  Effect.fn("cli.skills.remove")(function* (input) {
    const global = yield* Global.Service
    const result = yield* Effect.tryPromise({
      try: () =>
        Skills.removeSkill({
          name: input.name,
          scope: input.project ? "project" : "global",
          globalConfig: global.config,
          projectDirectory: process.cwd(),
        }),
      catch: (cause) => new Error(errorMessage(cause)),
    })
    process.stdout.write(`Removed skill "${result.name}" from ${result.path}${EOL}`)
  }),
)
