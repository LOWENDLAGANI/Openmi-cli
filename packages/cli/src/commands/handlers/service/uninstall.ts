import { EOL } from "os"
import { Effect } from "effect"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServiceAutostart } from "../../../services/service-autostart"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.uninstall,
  Effect.fn("cli.service.uninstall")(function* () {
    const removed = yield* ServiceAutostart.uninstall()
    yield* Service.stop(yield* ServiceConfig.options())
    process.stdout.write(
      (removed.removed
        ? `Removed Openmi background service (${removed.target})`
        : `No installed Openmi background service found (${removed.target})`) + EOL,
    )
  }),
)
