import { For, Match, Switch, createSignal, onMount } from "solid-js"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout } from "../ui/dialog"

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "signed_out" }
  | { kind: "ready"; credits: OpenmiCloud.OpenmiCredits }

/** `/credits`: the signed-in Openmi Cloud plan and quota. */
export function DialogCredits() {
  const theme = useTheme().surface("dialog")
  const [state, setState] = createSignal<State>({ kind: "loading" })

  onMount(() => {
    void OpenmiCloud.fetchCredits().then(
      (credits) => setState({ kind: "ready", credits }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        setState(message.includes("not signed in") ? { kind: "signed_out" } : { kind: "error", message })
      },
    )
  })

  const rows = () => {
    const current = state()
    if (current.kind !== "ready") return []
    const credits = current.credits
    const list: Array<[string, string]> = [
      ["Plan", credits.plan || "free"],
      ["Balance", `${formatNumber(credits.balance)} credits`],
      ["Wallet", `${formatNumber(credits.quota_wallet ?? credits.wallet_credit)} credits`],
    ]
    if (credits.pass_quota_remaining !== undefined || credits.pass_quota_total !== undefined) {
      list.push([
        "Pass",
        `${formatNumber(credits.pass_quota_remaining)} / ${formatNumber(credits.pass_quota_total)} remaining`,
      ])
    }
    if (credits.free_starter_quota !== undefined && credits.free_starter_quota !== null) {
      list.push(["Starter", `${formatNumber(credits.free_starter_quota)} credits`])
    }
    if (credits.daily_tokens_used !== undefined) {
      list.push([
        "Daily tokens",
        `${formatNumber(credits.daily_tokens_used)}${credits.daily_token_limit ? ` / ${formatNumber(credits.daily_token_limit)}` : ""}`,
      ])
    }
    if (credits.pass_expires_at) list.push(["Pass expires", credits.pass_expires_at])
    if (credits.paid_until) list.push(["Paid until", credits.paid_until])
    if (credits.pay_url) list.push(["Upgrade", credits.pay_url])
    return list
  }

  return (
    <DialogLayout header={<DialogHeader title="Openmi Cloud" description="Plan and credits" />}>
      <Switch>
        <Match when={state().kind === "loading"}>
          <text fg={theme.text.muted}>Loading credits...</text>
        </Match>
        <Match when={state().kind === "signed_out"}>
          <text fg={theme.text.muted}>Not signed in. Run `openmi login` in your terminal to sign in.</text>
        </Match>
        <Match when={state().kind === "error"}>
          <text fg={theme.text.feedback.error.base}>{(state() as Extract<State, { kind: "error" }>).message}</text>
        </Match>
        <Match when={state().kind === "ready"}>
          <box gap={1}>
            <For each={rows()}>
              {(row) => (
                <box flexDirection="row" gap={2}>
                  <text fg={theme.text.muted} width={14}>
                    {row[0]}
                  </text>
                  <text fg={theme.text.base}>{row[1]}</text>
                </box>
              )}
            </For>
          </box>
        </Match>
      </Switch>
    </DialogLayout>
  )
}

function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return "0"
  return Math.round(value).toLocaleString("en-US")
}
