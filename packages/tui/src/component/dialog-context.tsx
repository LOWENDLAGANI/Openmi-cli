import { createResource, For, Match, Switch } from "solid-js"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { errorMessage } from "../util/error"

const number = new Intl.NumberFormat("en-US")

/** `/context`: what is currently filling the model's context window. */
export function DialogContext(props: { sessionID: string }) {
  const client = useClient()
  const theme = useTheme().surface("dialog")
  const dialog = useDialog()
  dialog.setSize("large")
  const [usage] = createResource(() =>
    client.api.experimental.session.contextUsage({ sessionID: props.sessionID, topItems: 8 }),
  )

  const percent = () => {
    const data = usage()
    if (!data || data.window.limit <= 0) return undefined
    return Math.min(100, Math.round((data.window.measured / data.window.limit) * 100))
  }
  const barColor = () => {
    const value = percent() ?? 0
    if (value >= 90) return theme.text.feedback.error.base
    if (value >= 75) return theme.text.feedback.warning.base
    return theme.text.feedback.info.base
  }
  const bar = () => {
    const value = percent() ?? 0
    const filled = Math.round((value / 100) * 20)
    return { filled: "█".repeat(filled), empty: "░".repeat(Math.max(0, 20 - filled)) }
  }
  const cacheHit = () => {
    const cache = usage()?.cache
    if (!cache) return undefined
    const prompt = cache.session.input + cache.session.cacheRead + cache.session.cacheWrite
    if (prompt <= 0) return undefined
    return Math.round((cache.session.cacheRead / prompt) * 100)
  }
  const buckets = () =>
    (usage()?.buckets ?? [])
      .filter((bucket) => bucket.tokens > 0)
      .toSorted((a, b) => b.tokens - a.tokens)

  return (
    <DialogLayout header={<DialogHeader title="Context usage" />}>
      <Switch>
        <Match when={usage.error}>
          <text fg={theme.text.feedback.error.base}>Could not read context usage</text>
          <text fg={theme.text.muted}>{errorMessage(usage.error)}</text>
        </Match>
        <Match when={usage.loading}>
          <text fg={theme.text.muted}>Loading context usage…</text>
        </Match>
        <Match when={usage()}>
          {(data) => (
            <box gap={1}>
              <box gap={0}>
                <text fg={theme.text.base}>
                  {number.format(data().window.measured)} / {number.format(data().window.limit)} tokens
                  {percent() !== undefined ? ` (${percent()}%)` : ""}
                </text>
                <text fg={barColor()}>
                  {bar().filled}
                  <span style={{ fg: theme.border.base }}>{bar().empty}</span>
                </text>
                <text fg={theme.text.muted}>
                  Estimated total {number.format(data().estimatedTotal)} tokens
                  {data().window.compactionTrigger
                    ? ` · compacts at ${number.format(data().window.compactionTrigger!)}`
                    : ""}
                  {cacheHit() !== undefined ? ` · ${cacheHit()}% cached` : ""}
                  {data().compactionCount > 0 ? ` · ${data().compactionCount} compaction${data().compactionCount === 1 ? "" : "s"}` : ""}
                </text>
              </box>
              <box gap={0}>
                <text fg={theme.text.base}>
                  <b>Breakdown</b>
                </text>
                <For each={buckets()} fallback={<text fg={theme.text.muted}>Nothing in the context window yet</text>}>
                  {(bucket) => (
                    <box flexDirection="row" gap={1}>
                      <text fg={theme.text.muted} width={16} flexShrink={0}>
                        {bucket.id}
                      </text>
                      <text fg={theme.text.base}>{number.format(bucket.tokens)} tokens</text>
                      <text fg={theme.text.muted}>
                        · {bucket.count} item{bucket.count === 1 ? "" : "s"}
                      </text>
                    </box>
                  )}
                </For>
              </box>
              <text fg={theme.text.muted}>
                /compact summarizes older messages · /rewind restores an earlier turn
              </text>
            </box>
          )}
        </Match>
      </Switch>
    </DialogLayout>
  )
}
