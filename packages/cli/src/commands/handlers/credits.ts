import { EOL } from "node:os"
import { Effect } from "effect"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"

export default Runtime.handler(
  Commands.commands.credits,
  Effect.fn("cli.credits")(function* (input) {
    const credits = yield* Effect.tryPromise({
      try: () => OpenmiCloud.fetchCredits(),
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
    if (!credits) return
    if (input.json) {
      process.stdout.write(JSON.stringify(credits, null, 2) + EOL)
      return
    }
    const lines = [
      `Plan:       ${credits.plan ?? "free"}`,
      `Balance:    ${formatNumber(credits.balance)} credits`,
      `Quota:      ${formatNumber(credits.quota_wallet ?? credits.wallet_credit)} wallet credits`,
    ]
    if (credits.pass_quota_remaining !== undefined || credits.pass_quota_total !== undefined) {
      lines.push(
        `Pass:       ${formatNumber(credits.pass_quota_remaining)} / ${formatNumber(credits.pass_quota_total)} remaining` +
          (credits.pass_expires_at ? ` (expires ${credits.pass_expires_at})` : ""),
      )
    }
    if (credits.free_starter_quota !== undefined && credits.free_starter_quota !== null) {
      lines.push(`Starter:    ${formatNumber(credits.free_starter_quota)} free starter credits`)
    }
    if (credits.daily_tokens_used !== undefined) {
      lines.push(
        `Today:      ${formatNumber(credits.daily_tokens_used)} tokens` +
          (credits.daily_token_limit ? ` / ${formatNumber(credits.daily_token_limit)}` : ""),
      )
    }
    if (credits.paid_until) lines.push(`Paid until: ${credits.paid_until}`)
    if (credits.pay_url) lines.push(`Upgrade:    ${credits.pay_url}`)
    process.stdout.write(lines.join(EOL) + EOL)
  }),
)

function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return "0"
  return Math.round(value).toLocaleString("en-US")
}
