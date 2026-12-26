import { Plugin } from "@opencode/plugin/tui"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"
import { createSignal, onCleanup, onMount, Show } from "solid-js"

/** Openmi Cloud plan and remaining credits for the signed-in account; hidden when signed out. */
export function SidebarLimit(props: { context: Plugin.Context }) {
  const theme = props.context.theme
  const [credits, setCredits] = createSignal<OpenmiCloud.OpenmiCredits>()

  const load = () => {
    void OpenmiCloud.fetchCredits().then(setCredits, () => setCredits(undefined))
  }

  onMount(() => {
    load()
    const timer = setInterval(load, 60_000)
    onCleanup(() => clearInterval(timer))
  })

  return (
    <Show when={credits()}>
      {(value) => (
        <box>
          <text fg={theme.text.base}>
            <b>Openmi Cloud</b>
          </text>
          <text fg={theme.text.muted}>
            {value().plan || "free"} · {formatNumber(value().balance)} credits
          </text>
          <Show when={value().pass_quota_remaining !== undefined && value().pass_quota_remaining! > 0}>
            <text fg={theme.text.muted}>Pass: {formatNumber(value().pass_quota_remaining)} left</text>
          </Show>
        </box>
      )}
    </Show>
  )
}

function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return "0"
  return Math.round(value).toLocaleString("en-US")
}

export default Plugin.define({
  id: "openmi.sidebar.limit",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: () => <SidebarLimit context={context} />,
    })
  },
})
