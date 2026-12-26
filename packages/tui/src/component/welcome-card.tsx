import { TextAttributes } from "@opentui/core"
import { createMemo, createSignal, For, Show } from "solid-js"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { useData } from "../context/data"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useTuiApp, useTuiPaths } from "../context/runtime"
import { useTheme } from "../context/theme"
import { HorizontalDividerChars } from "../ui/border"
import { WELCOME_CARD_MAX_WIDTH, WELCOME_TWO_COLUMN_MIN_WIDTH } from "../ui/layout"
import { Locale } from "../util/locale"
import { useTerminalDimensions } from "../util/terminal-dimensions"

const OPENMI_MARK = ["▄█████▄", "██▀▀▀██", "▀█████▀"] as const

const TIPS = [
  "Run /init to create an OPENMI.md guide",
  "Use @ to mention files and ! for bash commands",
  "Press Shift+Tab to cycle accept-edits & plan mode",
] as const

export function WelcomeCard(props: { width?: number }) {
  const app = useTuiApp()
  const data = useData()
  const local = useLocal()
  const location = useLocation()
  const paths = useTuiPaths()
  const route = useRoute()
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const [hoveredSession, setHoveredSession] = createSignal<string>()

  const availableWidth = createMemo(() => props.width ?? Math.max(20, dimensions().width - 4))
  const twoColumn = createMemo(() => availableWidth() >= WELCOME_TWO_COLUMN_MIN_WIDTH)
  const cardWidth = createMemo(() => Math.min(availableWidth(), WELCOME_CARD_MAX_WIDTH))

  const directoryLabel = createMemo(() => {
    const dir = location.current?.directory ?? data.location.default().directory
    const branch = data.location.vcs.info(location.ref)?.branch.current
    const shortDir = formatHomePath(dir, paths.home)
    return branch ? `${shortDir} (${branch})` : shortDir
  })

  const modelSummary = createMemo(() => {
    const parsed = local.model.parsed()
    if (!parsed.model) return "Openmi Cloud"
    if (!parsed.provider) return parsed.model
    return `${parsed.model} · ${parsed.provider}`
  })

  const recentSessions = createMemo(() => {
    const currentDir = location.current?.directory ?? data.location.default().directory
    const activeID = route.data.type === "session" ? route.data.sessionID : undefined
    return data.session
      .list()
      .filter(
        (session) =>
          !session.parentID &&
          !session.time.archived &&
          session.id !== activeID &&
          session.location.directory === currentDir,
      )
      .toSorted((a, b) => b.time.updated - a.time.updated)
      .slice(0, 3)
  })

  const title = createMemo(() => ` ✻ Openmi v${app.version} `)

  return (
    <Show
      when={twoColumn()}
      fallback={
        <box
          width="100%"
          maxWidth={cardWidth()}
          flexShrink={0}
          border
          borderStyle="rounded"
          borderColor={theme.border.brand}
          title={title()}
          titleColor={theme.text.brand}
          paddingLeft={2}
          paddingRight={2}
          paddingTop={1}
          paddingBottom={1}
          flexDirection="column"
          gap={0}
        >
          <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
            Welcome back!
          </text>
          <text fg={theme.text.muted} wrapMode="none" truncate>
            {modelSummary()}
          </text>
          <text fg={theme.text.muted} wrapMode="none" truncate>
            {directoryLabel()}
          </text>
        </box>
      }
    >
      <box
        width="100%"
        maxWidth={cardWidth()}
        flexShrink={0}
        border
        borderStyle="rounded"
        borderColor={theme.border.brand}
        title={title()}
        titleColor={theme.text.brand}
        flexDirection="row"
        paddingTop={1}
        paddingBottom={1}
      >
        <box
          width={38}
          flexShrink={0}
          flexDirection="column"
          alignItems="center"
          justifyContent="center"
          paddingLeft={2}
          paddingRight={2}
          gap={1}
        >
          <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
            Welcome back!
          </text>
          <box flexDirection="column" alignItems="center">
            <For each={OPENMI_MARK}>
              {(row) => (
                <text fg={theme.text.brand} selectable={false}>
                  {row}
                </text>
              )}
            </For>
          </box>
          <box flexDirection="column" alignItems="center" width="100%">
            <text fg={theme.text.muted} wrapMode="none" truncate>
              {modelSummary()}
            </text>
            <text fg={theme.text.muted} wrapMode="none" truncate>
              {directoryLabel()}
            </text>
          </box>
        </box>

        <box width={1} flexShrink={0} border={["left"]} borderColor={theme.border.brand} />

        <box flexGrow={1} minWidth={0} flexDirection="column" paddingLeft={2} paddingRight={2} gap={0}>
          <text fg={theme.text.brand} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
            Tips for getting started
          </text>
          <For each={TIPS}>
            {(tip) => (
              <text fg={theme.text.muted} wrapMode="none" truncate>
                {tip}
              </text>
            )}
          </For>
          <box
            height={1}
            width="100%"
            border={["top"]}
            borderColor={theme.border.base}
            customBorderChars={HorizontalDividerChars}
            marginTop={1}
          />
          <text fg={theme.text.brand} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
            Recent activity
          </text>
          <Show
            when={recentSessions().length > 0}
            fallback={
              <text fg={theme.text.muted} wrapMode="none" truncate>
                No recent sessions in this directory
              </text>
            }
          >
            <For each={recentSessions()}>
              {(session) => {
                const isHovered = () => hoveredSession() === session.id
                return (
                  <box
                    flexDirection="row"
                    justifyContent="space-between"
                    gap={2}
                    width="100%"
                    onMouseOver={() => setHoveredSession(session.id)}
                    onMouseOut={() => setHoveredSession(undefined)}
                    onMouseUp={() => route.navigate({ type: "session", sessionID: session.id })}
                  >
                    <text
                      fg={isHovered() ? theme.text.base : theme.text.muted}
                      wrapMode="none"
                      truncate
                      flexGrow={1}
                      minWidth={0}
                    >
                      • {Locale.truncate(withTimestampedFallback(session), 36)}
                    </text>
                    <text fg={theme.text.muted} flexShrink={0} wrapMode="none">
                      {relativeAge(session.time.updated)}
                    </text>
                  </box>
                )
              }}
            </For>
          </Show>
          <text fg={theme.text.muted} wrapMode="none" truncate>
            /resume for more
          </text>
        </box>
      </box>
    </Show>
  )
}

function formatHomePath(directory: string, home: string) {
  if (!home || !directory.startsWith(home)) return directory
  const suffix = directory.slice(home.length)
  if (!suffix) return "~"
  if (suffix.startsWith("/") || suffix.startsWith("\\")) return `~${suffix}`
  return directory
}

function relativeAge(timestamp: number) {
  const delta = Math.max(0, Date.now() - timestamp)
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days === 1) return "yesterday"
  if (days < 30) return `${days}d ago`
  return new Date(timestamp).toLocaleDateString()
}
