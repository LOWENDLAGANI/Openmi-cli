import { EOL } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { Skills } from "@opencode/util/skills"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.skills.commands.list,
  Effect.fn("cli.skills.list")(function* () {
    const global = yield* Global.Service
    const entries = yield* Effect.promise(() =>
      Skills.listSkills({ globalConfig: global.config, projectDirectory: process.cwd(), home: global.home }),
    )
    if (entries.length === 0) {
      process.stdout.write("No skills installed" + EOL)
      return
    }
    const nameWidth = Math.max(4, ...entries.map((entry) => entry.id.length))
    const sourceWidth = Math.max(6, ...entries.map((entry) => entry.source.length))
    for (const entry of entries) {
      const description = entry.description ? ` - ${entry.description}` : ""
      process.stdout.write(
        `${entry.id.padEnd(nameWidth)}  ${entry.source.padEnd(sourceWidth)}  ${path.relative(process.cwd(), entry.path) || entry.path}${description}${EOL}`,
      )
    }
  }),
)
