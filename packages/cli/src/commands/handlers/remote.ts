import { EOL } from "os"
import { Effect, Schedule } from "effect"
import { Service } from "@opencode/client/effect/service"
import { Openmi } from "@opencode/client/promise"
import { renderUnicodeCompact } from "@opencode/util/qr"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { RemoteTunnel } from "../../services/remote-tunnel"
import { ServiceAutostart } from "../../services/service-autostart"
import { ServiceConfig } from "../../services/service-config"

export default Runtime.handler(
  Commands.commands.remote,
  Effect.fn("cli.remote")(function* (input: Runtime.Input<typeof Commands.commands.remote>) {
    if (input.off) {
      yield* ServiceConfig.set("remote", "false")
      process.stdout.write("Remote control turned off." + EOL)
      return
    }

    const config = yield* ServiceConfig.read()
    if (config.disabled === true) yield* ServiceConfig.unset("disabled")

    yield* ServiceConfig.assertRemoteAllowed()

    if (config.remote === undefined) {
      yield* ServiceConfig.acceptRemote()
      yield* ServiceConfig.set("remote", "true")
    }

    // Best-effort boot auto-start so the PC stays reachable after restarts.
    yield* ServiceAutostart.install({ env: ServiceConfig.processEnv(config.env) }).pipe(Effect.ignore)

    const endpoint = yield* Service.ensure(yield* ServiceConfig.options())
    const client = Openmi.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    yield* ServiceConfig.assertRemoteAllowed(client)

    const url = yield* waitForTunnelURL(client)
    const pairing = yield* Effect.tryPromise({ try: () => client.server.pair(), catch: (cause) => cause })
    const link = new URL(`/auth/connect/${pairing.code}`, url).href
    const qr = renderUnicodeCompact(JSON.stringify({ code: pairing.code, urls: [url] }), {
      border: 2,
    })
      .split("\n")
      .map((line) => "  " + line)
      .join(EOL)

    process.stdout.write(
      [
        "",
        "  Scan this QR code in Openmi Android to connect:",
        "",
        qr,
        "",
        "  Or paste this URL in Openmi Android:",
        `  ${link}`,
        "",
        `  Link works once and expires in ${Math.round(pairing.expires_in / 60)} minutes. Once paired, your phone stays connected across restarts.`,
        "",
      ].join(EOL) + EOL,
    )
  }),
)

const waitForTunnelURL = Effect.fnUntraced(function* (client: ReturnType<typeof Openmi.make>) {
  const tunnelURL = Effect.gen(function* () {
    const route = (yield* ServiceConfig.read()).remote?.route
    const hostname = route === undefined ? undefined : yield* RemoteTunnel.hostname(route)
    const info = yield* Effect.tryPromise(() => client.server.info())
    const url = info.urls.find((candidate) => hostname !== undefined && new URL(candidate).hostname === hostname)
    if (url === undefined) return yield* Effect.fail(new Error("Remote tunnel is not ready"))
    return url
  })
  return yield* tunnelURL.pipe(
    Effect.retry({ schedule: Schedule.spaced("1 second") }),
    Effect.timeoutOrElse({
      duration: "3 minutes",
      orElse: () =>
        Effect.fail(
          new Error(
            [
              "Timed out waiting for the remote tunnel; run `openmi remote` again to retry.",
              "Behind an HTTP proxy, give the background service its address with `openmi service set env HTTPS_PROXY <url>`.",
            ].join(EOL),
          ),
        ),
    }),
  )
})
