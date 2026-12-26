import { RGBA, TextAttributes, type MouseEvent } from "@opentui/core"
import type { JSX } from "solid-js"
import { Show } from "solid-js"
import { useConfig } from "../../config"
import { useTheme } from "../../context/theme"
import "../../component/spinner-renderable"

export const CLAUDE_STAR_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽"] as const
export const CLAUDE_DOT_FRAMES = ["⏺", "∙"] as const

export type StatusDotState = "running" | "permission" | "completed" | "error" | "denied" | "prose"

export function StatusDot(props: { state: StatusDotState; color?: RGBA }) {
  const theme = useTheme()
  const config = useConfig().data
  const color = () => {
    if (props.color) return props.color
    if (props.state === "permission") return theme.text.feedback.warning.base
    if (props.state === "running") return theme.text.brand
    if (props.state === "completed") return theme.text.feedback.success.base
    if (props.state === "error") return theme.text.feedback.error.base
    if (props.state === "denied") return theme.text.muted
    return theme.text.base
  }

  return (
    <box width={2} flexShrink={0}>
      <Show
        when={(props.state === "running" || props.state === "permission") && (config.animations ?? true)}
        fallback={
          <text fg={color()} selectable={false}>
            {"⏺ "}
          </text>
        }
      >
        <spinner frames={[...CLAUDE_DOT_FRAMES]} interval={450} color={color()} />
      </Show>
    </box>
  )
}

export function ClaudeStarSpinner(props: { color?: RGBA }) {
  const theme = useTheme()
  const config = useConfig().data
  const color = () => props.color ?? theme.text.brand
  return (
    <box width={2} flexShrink={0}>
      <Show
        when={config.animations ?? true}
        fallback={
          <text fg={color()} selectable={false}>
            {"✻ "}
          </text>
        }
      >
        <spinner frames={[...CLAUDE_STAR_FRAMES]} interval={120} color={color()} />
      </Show>
    </box>
  )
}

export function ClaudeToolCall(props: {
  state: StatusDotState
  verb: string
  arg?: string
  argColor?: RGBA
  status?: JSX.Element
  denied?: boolean
  onMouseOver?: () => void
  onMouseOut?: () => void
  onMouseUp?: (event: MouseEvent) => void
  children?: JSX.Element
}) {
  const theme = useTheme()
  const headerColor = () => {
    if (props.state === "error") return theme.text.feedback.error.base
    if (props.state === "permission") return theme.text.feedback.warning.base
    if (props.denied) return theme.text.muted
    return theme.text.base
  }

  return (
    <box flexDirection="column" flexShrink={0}>
      <box
        flexDirection="row"
        onMouseOver={props.onMouseOver}
        onMouseOut={props.onMouseOut}
        onMouseUp={props.onMouseUp}
      >
        <StatusDot state={props.state} />
        <box flexDirection="row" flexWrap="wrap" columnGap={1} flexGrow={1} minWidth={0}>
          <text
            fg={headerColor()}
            attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
            wrapMode="word"
          >
            <span style={{ attributes: TextAttributes.BOLD }}>{props.verb}</span>
            <Show when={props.arg}>
              <span style={{ fg: props.argColor ?? theme.text.muted }}>({props.arg})</span>
            </Show>
          </text>
          {props.status}
        </box>
      </box>
      {props.children}
    </box>
  )
}

export function ClaudeSubRow(props: { children: JSX.Element; color?: RGBA }) {
  const theme = useTheme()
  return (
    <box flexDirection="row" paddingLeft={2} flexShrink={0}>
      <text width={3} flexShrink={0} fg={props.color ?? theme.text.muted} selectable={false}>
        {"⎿  "}
      </text>
      <box flexGrow={1} minWidth={0} flexDirection="column">
        {props.children}
      </box>
    </box>
  )
}
