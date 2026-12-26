import { EOL } from "node:os"
import { Effect } from "effect"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"

export default Runtime.handler(
  Commands.commands.logout,
  Effect.fn("cli.logout")(function* () {
    const credentials = yield* Effect.promise(() => OpenmiCloud.readCredentials())
    if (!credentials) {
      process.stdout.write(`You are not signed in to Openmi.${EOL}`)
      return
    }
    yield* Effect.promise(() => OpenmiCloud.logout())
    process.stdout.write(`Logged out of Openmi.${EOL}`)
  }),
)
