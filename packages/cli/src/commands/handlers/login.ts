import { EOL } from "node:os"
import { Effect } from "effect"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { openUrl } from "../../ui/prompt"

export default Runtime.handler(
  Commands.commands.login,
  Effect.fn("cli.login")(function* (input) {
    const start = yield* Effect.tryPromise({
      try: () => OpenmiCloud.startDeviceLogin("cli"),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    })

    process.stdout.write(
      [
        "Sign in to Openmi Cloud",
        "",
        "To sign in to Openmi, open this URL in any browser:",
        `  ${start.verify_url}`,
        "",
        "Confirm this one-time code:",
        `  ${start.user_code}`,
        "",
      ].join(EOL),
    )

    if (!input.noBrowser) {
      yield* openUrl(start.verify_url).pipe(Effect.ignore)
    }

    process.stdout.write(`Waiting for approval...${EOL}`)

    const credentials = yield* Effect.tryPromise({
      try: async () => {
        let interval = start.interval > 0 ? start.interval : 5
        const deadline = Date.now() + (start.expires_in > 0 ? start.expires_in : 600) * 1000
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, interval * 1000))
          const result = await OpenmiCloud.pollDeviceLogin(start.device_code)
          if (result.status === "pending") continue
          if (result.status === "slow_down") {
            interval = result.interval ?? interval + 2
            continue
          }
          if (result.status === "denied") throw new Error("Openmi login was denied in the browser.")
          if (result.status === "expired") throw new Error("Openmi login code expired. Run `openmi login` again.")
          return result.credentials
        }
        throw new Error("Openmi login timed out. Run `openmi login` again.")
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    })

    yield* Effect.promise(() => OpenmiCloud.writeCredentials(credentials))

    yield* Effect.promise(async () => {
      const stamped = await OpenmiCloud.stampSignupPlatform("cli")
      if (stamped) await OpenmiCloud.trackEvent("signup_done", { platform: "cli", method: "device_login" })
    })

    const email =
      credentials.email ??
      (yield* Effect.promise(() => OpenmiCloud.whoami().catch(() => undefined)))?.email
    process.stdout.write((email ? `Logged in as ${email}.` : "Logged in successfully.") + EOL)
  }),
)
