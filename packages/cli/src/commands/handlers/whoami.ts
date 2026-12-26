import { EOL } from "node:os"
import { Effect } from "effect"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"

export default Runtime.handler(
  Commands.commands.whoami,
  Effect.fn("cli.whoami")(function* () {
    const credentials = yield* Effect.promise(() => OpenmiCloud.getCredentials().catch(() => undefined))
    if (!credentials) {
      process.stdout.write(`You are not signed in to Openmi. Run \`openmi login\` to sign in.${EOL}`)
      process.exitCode = 1
      return
    }
    const user = yield* Effect.tryPromise({
      try: () => OpenmiCloud.whoami(),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          process.stderr.write(`${error.message}${EOL}`)
          process.exitCode = 1
          return undefined
        }),
      ),
    )
    if (!user) return
    const email = user.email ?? credentials.email
    if (email) process.stdout.write(`${email}${EOL}`)
    process.stdout.write(`${user.id}${EOL}`)
  }),
)
