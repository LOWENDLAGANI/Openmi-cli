import { createMemo, createSignal, Match, Show, Switch } from "solid-js"
import { RGBA, TextAttributes, type MouseEvent } from "@opentui/core"
import { useRenderer, type JSX } from "@opentui/solid"
import type {
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantText,
} from "@opencode/client"
import { viewerMedia, type MediaItem } from "../../component/media/model"
import { MediaStrip } from "../../component/media/strip"
import { useTranscriptMedia } from "../../config/flag"
import { useMedia } from "../../context/media"
import { createSyntaxStyleMemo, useTheme, useThemes } from "../../context/theme"
import { reasoningSummary } from "../../context/thinking"
import { usePlugin } from "../../plugin/context"
import { PROSE_MAX_WIDTH } from "../../ui/layout"
import { Locale } from "../../util/locale"
import { inPart } from "./gallery"
import { use } from "./render-context"
import { generateThinkingSyntax } from "./thinking-syntax"
import { canonicalToolName } from "../../util/tool-display"
import { useSessionLinks } from "../../ui/session-link"
import { useInlineMath } from "../../ui/inline-math"
import { useFindHighlight } from "./find-view"
import { ClaudeStarSpinner, ClaudeSubRow, StatusDot } from "./claude-tool"

export const INLINE_TOOL_ICON_WIDTH = 2

const toolDisplays = new Set([
  "shell",
  "glob",
  "read",
  "grep",
  "webfetch",
  "websearch",
  "write",
  "edit",
  "subagent",
  "execute",
  "patch",
  "todowrite",
  "question",
  "skill",
])

export function toolDisplay(tool: string) {
  const normalized = canonicalToolName(tool)
  return toolDisplays.has(normalized) ? normalized : "generic"
}

export function ReasoningPart(props: {
  last: boolean
  part: SessionMessageAssistantReasoning
  message: SessionMessageAssistant
}) {
  const ctx = use()
  // Collapsed by default in hide mode: a single line throughout, so the
  // layout never shifts. Click or Ctrl+O to open the full markdown block.
  const [expanded, setExpanded] = createSignal(false)

  const content = createMemo(() => reasoningContent(props.part))
  const isDone = createMemo(
    () => props.part.time?.completed !== undefined || props.message.time.completed !== undefined,
  )
  const inMinimal = createMemo(() => ctx.thinkingMode() === "hide")
  const isOpen = createMemo(() => !inMinimal() || expanded() || Boolean(ctx.transcriptExpanded?.()))
  const duration = createMemo(() => {
    const end = props.part.time?.completed ?? props.message.time.completed
    const start = props.part.time?.created ?? props.message.time.created
    return end === undefined ? 0 : Math.max(0, end - start)
  })
  const summary = createMemo(() => reasoningSummary(content()))
  const toggle = () => {
    if (!inMinimal()) return
    setExpanded((prev) => !prev)
  }

  return (
    <Show when={content()}>
      <box flexDirection="column" flexShrink={0}>
        <box onMouseUp={toggle}>
          <ReasoningHeader
            toggleable={inMinimal()}
            open={isOpen()}
            done={isDone()}
            title={inMinimal() && !isOpen() ? summary().title : null}
            duration={isDone() ? Locale.duration(duration()) : undefined}
          />
        </box>
        <Show when={isOpen()}>
          <ClaudeSubRow>
            <box maxWidth={PROSE_MAX_WIDTH}>
              <ReasoningBody content={content()} streaming={!isDone()} sourceStreaming={true} />
            </box>
          </ClaudeSubRow>
        </Show>
      </box>
    </Show>
  )
}

/**
 * Reasoning in the reasoning colors. Rendered mode draws it with OpenTUI's native Markdown, as answers are drawn, so
 * none of it goes to the highlighter; source mode keeps the highlighted Markdown source.
 */
export function ReasoningBody(props: { content: string; streaming: boolean; sourceStreaming: boolean }) {
  const ctx = use()
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const renderer = useRenderer()
  const thinkingSyntax = createSyntaxStyleMemo(() =>
    generateThinkingSyntax(syntax(), theme.text.muted, renderer.nativeScene),
  )
  return (
    <Show
      when={ctx.markdownMode() === "rendered"}
      fallback={
        <code
          filetype="markdown"
          drawUnstyledText={false}
          streaming={props.sourceStreaming}
          syntaxStyle={thinkingSyntax()}
          content={props.content}
          conceal={false}
          fg={theme.text.muted}
        />
      }
    >
      <markdown
        streaming={props.streaming}
        syntaxStyle={thinkingSyntax()}
        content={props.content}
        tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
        conceal={true}
        fg={theme.text.muted}
      />
    </Show>
  )
}

export function reasoningContent(part: SessionMessageAssistantReasoning) {
  // OpenRouter encrypts some reasoning blocks; drop the placeholder.
  return part.text.replace("[REDACTED]", "").trim()
}

function ReasoningHeader(props: {
  toggleable: boolean
  open: boolean
  done: boolean
  title: string | null
  duration?: string
}) {
  const theme = useTheme()

  return (
    <Switch>
      <Match when={!props.done}>
        <box flexDirection="row">
          <ClaudeStarSpinner color={theme.text.brand} />
          <text fg={theme.text.muted} attributes={TextAttributes.ITALIC} wrapMode="none" truncate>
            {props.title ? `Thinking: ${props.title}` : "Thinking…"}
          </text>
        </box>
      </Match>
      <Match when={true}>
        <box flexDirection="row">
          <text width={2} flexShrink={0} fg={theme.text.muted} selectable={false}>
            {"✻ "}
          </text>
          <text fg={theme.text.muted} attributes={TextAttributes.ITALIC} wrapMode="none" truncate>
            <span>Thought</span>
            <Show when={props.duration}>
              <span> for {props.duration}</span>
            </Show>
            <Show when={props.title}>
              <span> · {props.title}</span>
            </Show>
            <Show when={props.toggleable && !props.open}>
              <span> (ctrl+o to expand)</span>
            </Show>
          </text>
        </box>
      </Match>
    </Switch>
  )
}

export function TextPart(props: {
  last: boolean
  part: SessionMessageAssistantText
  partID: string
  message: SessionMessageAssistant
}) {
  const ctx = use()
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const plugins = usePlugin()
  const links = useSessionLinks()
  const math = useInlineMath()
  const find = useFindHighlight(() => ({
    messageID: props.message.id,
    partID: props.partID,
    text: props.part.text.trim(),
  }))
  return (
    <Show when={props.part.text.trim()}>
      <box flexDirection="row" flexShrink={0}>
        <StatusDot state="prose" />
        <box flexGrow={1} minWidth={0} maxWidth={PROSE_MAX_WIDTH}>
          {/* Configure custom nodes before parsing; apply content before streaming so completion keeps the final tokens. */}
          <markdown
            ref={(renderable) => {
              links(renderable)
              math(renderable)
              find(renderable)
            }}
            syntaxStyle={syntax()}
            renderBlock={plugins.markdown()}
            content={props.part.text.trim()}
            streaming={props.message.time.completed === undefined}
            tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
            conceal={ctx.markdownMode() === "rendered"}
            fg={theme.markdown.text}
            bg={theme.background.base}
          />
        </box>
      </box>
      <SessionMedia match={inPart(props.message.id, props.partID)} />
    </Show>
  )
}

// The gallery items `match` selects. A tile opens the viewer over the whole session's gallery at that item, while the
// transcript shows media.
export function SessionMedia(props: { match: (item: MediaItem) => boolean; paddingLeft?: number }) {
  const ctx = use()
  const media = useMedia()
  const gallery = () => ctx.media?.() ?? []
  const transcriptMedia = useTranscriptMedia()
  const items = createMemo(() => (transcriptMedia() ? gallery().filter(props.match) : []))
  const paddingLeft = () => props.paddingLeft ?? 2

  return (
    <Show when={items().length > 0}>
      <box flexShrink={0} paddingTop={1} paddingLeft={paddingLeft()} paddingRight={2} paddingBottom={1}>
        <MediaStrip
          items={items()}
          width={ctx.width - paddingLeft() - 2}
          height={Math.max(4, Math.min(8, Math.floor(ctx.terminal.height / 4)))}
          onOpen={(index) => {
            const view = viewerMedia(gallery(), items()[index])
            media.openViewer(view.items, view.index)
          }}
        />
      </box>
    </Show>
  )
}

export function InlineToolRow(props: {
  icon: string
  iconColor?: RGBA
  color?: RGBA
  errorColor?: RGBA
  failed?: boolean
  denied?: boolean
  error?: string
  errorExpanded?: boolean
  complete: unknown
  pending: string
  failure?: string
  spinner?: boolean
  status?: JSX.Element
  children: JSX.Element
  onMouseOver?: () => void
  onMouseOut?: () => void
  onMouseUp?: (event: MouseEvent) => void
}) {
  const theme = useTheme()
  const dotState = () => {
    if (props.failed) return "error" as const
    if (props.denied) return "denied" as const
    if (props.spinner || (!props.complete && !props.failed)) return "running" as const
    return "completed" as const
  }

  return (
    <box flexDirection="column" onMouseOver={props.onMouseOver} onMouseOut={props.onMouseOut} onMouseUp={props.onMouseUp}>
      <Switch>
        <Match when={props.spinner}>
          <box flexDirection="row">
            <StatusDot state="running" color={props.iconColor} />
            <Show
              when={props.status}
              fallback={
                <text flexGrow={1} fg={props.color ?? theme.text.base}>
                  {props.children}
                </text>
              }
            >
              {(status) => (
                <InlineToolLabel color={props.color ?? theme.text.base} status={status()}>
                  {props.children}
                </InlineToolLabel>
              )}
            </Show>
          </box>
        </Match>
        <Match when={true}>
          <Show
            fallback={
              <box flexDirection="row">
                <StatusDot state="running" color={props.iconColor} />
                <text flexGrow={1} fg={props.color ?? theme.text.muted}>
                  {props.pending}
                </text>
              </box>
            }
            when={props.complete || props.failed}
          >
            <box flexDirection="row">
              <StatusDot state={dotState()} color={props.failed ? props.errorColor : props.iconColor} />
              <Show
                when={props.status}
                fallback={
                  <text
                    flexGrow={1}
                    fg={props.failed ? props.errorColor : (props.color ?? theme.text.base)}
                    attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
                  >
                    {props.failed && !props.complete ? (props.failure ?? props.children) : props.children}
                  </text>
                }
              >
                {(status) => (
                  <InlineToolLabel
                    color={props.failed ? props.errorColor : (props.color ?? theme.text.base)}
                    denied={props.denied}
                    status={status()}
                  >
                    {props.failed && !props.complete ? (props.failure ?? props.children) : props.children}
                  </InlineToolLabel>
                )}
              </Show>
            </box>
          </Show>
        </Match>
      </Switch>
      <Show when={props.failed && props.errorExpanded && props.error}>
        <ClaudeSubRow color={props.errorColor}>
          <text fg={props.errorColor}>{props.error}</text>
        </ClaudeSubRow>
      </Show>
    </box>
  )
}

function InlineToolLabel(props: { color?: RGBA; denied?: boolean; status: JSX.Element; children: JSX.Element }) {
  return (
    <box flexDirection="row" flexWrap="wrap" columnGap={1} flexGrow={1}>
      <text
        maxWidth="100%"
        flexShrink={0}
        fg={props.color}
        attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
      >
        {props.children}
      </text>
      {props.status}
    </box>
  )
}
