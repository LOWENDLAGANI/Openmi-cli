import { EOL } from "os"
import { Effect } from "effect"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServiceAutostart } from "../../../services/service-autostart"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.install,
  Effect.fn("cli.service.install")(function* () {
    const config = yield* ServiceConfig.read()
    if (config.disabled === true)
      return yield* Effect.fail(
        new Error("Background service is disabled; run `openmi service unset disabled` first"),
      )
    const installed = yield* ServiceAutostart.install({ env: ServiceConfig.processEnv(config.env) })
    const transport = yield* Service.ensure(yield* ServiceConfig.options())
    process.stdout.write(
      [
        `Installed Openmi background service (${installed.target})`,
        `Server listening at ${transport.url}`,
        ...(installed.note ? [installed.note] : []),
      ].join(EOL) + EOL,
    )
  }),
)
