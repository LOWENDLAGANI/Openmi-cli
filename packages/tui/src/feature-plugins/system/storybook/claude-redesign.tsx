import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { createSignal, Show } from "solid-js"
import { useTerminalDimensions } from "../../../util/terminal-dimensions"
import { WelcomeCard } from "../../../component/welcome-card"
import { PatchDiff } from "../../../component/patch-diff"
import { useThemes } from "../../../context/theme"
import { ClaudeStarSpinner, ClaudeSubRow, ClaudeToolCall } from "../../../routes/session/claude-tool"
import { SessionQuestion } from "../../../routes/session/permission"
import { PROSE_MAX_WIDTH } from "../../../ui/layout"
import type { Story } from "./index"
import { StoryFooter } from "./footer"

const SAMPLE_DIFF = `@@ -82,6 +82,9 @@ export function Home() {
-  return <box alignItems="center"><Logo /></box>
+  return (
+    <box flexDirection="column" paddingLeft={2} paddingRight={2}>
+      <WelcomeCard />
+    </box>
+  )
 }`

const MODES = ["normal", "autoaccept", "plan"] as const

function ClaudeRedesignStory(props: { context: Plugin.Context }) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme
  const themes = useThemes()
  const [streaming, setStreaming] = createSignal(false)
  const [modeIndex, setModeIndex] = createSignal(0)
  const [showPermission, setShowPermission] = createSignal(false)
  const [expanded, setExpanded] = createSignal(false)
  const [lastDecision, setLastDecision] = createSignal<string>()

  const mode = () => MODES[modeIndex()]
  const contentWidth = () => Math.max(24, dimensions().width - 4)

  props.context.keymap.layer(() => ({
    commands: [
      {
        bind: "escape",
        title: "Back to storybook",
        group: "Storybook",
        run: () => props.context.ui.router.navigate({ type: "plugin", name: "storybook" }),
      },
      {
        bind: "1",
        title: "Toggle streaming state",
        group: "Storybook",
        run: () => setStreaming((value) => !value),
      },
      {
        bind: "2",
        title: "Cycle workflow mode",
        group: "Storybook",
        run: () => setModeIndex((value) => (value + 1) % MODES.length),
      },
      {
        bind: "3",
        title: "Toggle permission card",
        group: "Storybook",
        run: () => setShowPermission((value) => !value),
      },
      {
        bind: "4",
        title: "Toggle Ctrl+O expand",
        group: "Storybook",
        run: () => setExpanded((value) => !value),
      },
      {
        bind: "r",
        title: "Reset fixture",
        group: "Storybook",
        run: () => {
          setStreaming(false)
          setModeIndex(0)
          setShowPermission(false)
          setExpanded(false)
          setLastDecision(undefined)
        },
      },
    ],
  }))

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
    >
      <scrollbox flexGrow={1} minHeight={0}>
        <box flexDirection="column" paddingTop={1} paddingLeft={2} paddingRight={2} gap={1}>
          <WelcomeCard width={contentWidth()} />

          <box flexDirection="row">
            <text width={2} flexShrink={0} fg={theme.text.muted} attributes={TextAttributes.BOLD}>
              {"❯ "}
            </text>
            <text fg={theme.text.base}>Redesign the CLI to match Claude Code v2 on desktop and run typecheck</text>
          </box>

          <box flexDirection="column">
            <box flexDirection="row">
              <text width={2} flexShrink={0} fg={theme.text.muted}>
                {"✻ "}
              </text>
              <text fg={theme.text.muted} attributes={TextAttributes.ITALIC}>
                Thought for 3s{expanded() ? "" : " (ctrl+o to expand)"}
              </text>
            </box>
            <Show when={expanded()}>
              <ClaudeSubRow>
                <text fg={theme.text.muted}>
                  Auditing theme schema, single-column desktop shell, welcome card, transcript tools, and docked composer.
                </text>
              </ClaudeSubRow>
            </Show>
          </box>

          <ClaudeToolCall state="completed" verb="Read" arg="packages/tui/src/routes/home.tsx">
            <ClaudeSubRow>
              <text fg={theme.text.muted}>Read 180 lines</text>
            </ClaudeSubRow>
          </ClaudeToolCall>

          <ClaudeToolCall state="completed" verb="Update" arg="packages/tui/src/routes/home.tsx">
            <ClaudeSubRow>
              <text fg={theme.text.muted}>Added 5 lines, removed 1 line</text>
            </ClaudeSubRow>
            <box paddingLeft={4}>
              <PatchDiff
                diff={SAMPLE_DIFF}
                hunkFg={theme.diff.text.hunkHeader}
                view={contentWidth() > 120 ? "split" : "unified"}
                filetype="tsx"
                syntaxStyle={themes.currentSyntax()}
                showLineNumbers={true}
                width="100%"
                wrapMode="word"
                fg={theme.text.base}
                addedBg={theme.diff.background.added}
                removedBg={theme.diff.background.removed}
                contextBg={theme.diff.background.context}
                addedSignColor={theme.diff.highlight.added}
                removedSignColor={theme.diff.highlight.removed}
                lineNumberFg={theme.diff.lineNumber.text}
                lineNumberBg={theme.diff.background.context}
                addedLineNumberBg={theme.diff.lineNumber.background.added}
                removedLineNumberBg={theme.diff.lineNumber.background.removed}
              />
            </box>
          </ClaudeToolCall>

          <ClaudeToolCall state="completed" verb="Bash" arg="bun run --cwd packages/tui typecheck">
            <ClaudeSubRow>
              <text fg={theme.text.muted}>Checked 184 files in 612ms. 0 errors.</text>
            </ClaudeSubRow>
          </ClaudeToolCall>

          <box flexDirection="row">
            <text width={2} flexShrink={0} fg={theme.text.base}>
              {"⏺ "}
            </text>
            <box flexGrow={1} minWidth={0} maxWidth={PROSE_MAX_WIDTH}>
              <text fg={theme.text.base} wrapMode="word">
                Replaced the 3-column chrome with the single-column Claude Code v2 desktop layout, 2-column WelcomeCard,
                rounded composer, and inline permission cards.
              </text>
            </box>
          </box>
        </box>
      </scrollbox>

      <box paddingLeft={2} paddingRight={2} flexShrink={0} flexDirection="column">
        <Show when={streaming()}>
          <box flexDirection="row" paddingLeft={1} height={1}>
            <ClaudeStarSpinner color={theme.text.brand} />
            <text wrapMode="none" truncate>
              <span style={{ fg: theme.text.brand, attributes: TextAttributes.BOLD }}>Thinking…</span>
              <span style={{ fg: theme.text.muted }}> (esc to interrupt · 12s · ↓ 1.4K tokens)</span>
            </text>
          </box>
        </Show>

        <Show
          when={showPermission()}
          fallback={
            <>
              <box
                width="100%"
                border
                borderStyle="rounded"
                borderColor={mode() === "plan" ? theme.text.feedback.info.base : theme.border.focused}
                paddingLeft={1}
                paddingRight={1}
                flexDirection="row"
              >
                <text width={2} flexShrink={0} fg={theme.text.brand} attributes={TextAttributes.BOLD}>
                  {"❯ "}
                </text>
                <text fg={theme.text.muted}>Try "fix typecheck errors"</text>
              </box>
              <box flexDirection="row" justifyContent="space-between" paddingLeft={1} paddingRight={1}>
                <text
                  fg={
                    mode() === "plan"
                      ? theme.text.feedback.info.base
                      : mode() === "autoaccept"
                        ? theme.text.brand
                        : theme.text.muted
                  }
                >
                  {mode() === "plan"
                    ? "⏸ plan mode on (shift+tab to cycle)"
                    : mode() === "autoaccept"
                      ? "⏵⏵ accept edits on (shift+tab to cycle)"
                      : "? for shortcuts"}
                </text>
                <text fg={theme.text.muted}>claude-sonnet-4-5 · ▪▪▫▫ 22% · $0.04</text>
              </box>
            </>
          }
        >
          <SessionQuestion
            title="Edit file"
            instance="story-permission"
            body={
              <box paddingLeft={1}>
                <text fg={theme.text.base}>Do you want to make this edit to home.tsx?</text>
              </box>
            }
            options={{
              once: "Yes",
              always: "Yes, allow all edits during this session",
              reject: "No, and tell Openmi what to do differently",
            }}
            onSelect={(option) => {
              setLastDecision(String(option))
              setShowPermission(false)
            }}
          />
        </Show>
      </box>

      <StoryFooter
        context={props.context}
        title="storybook / claude code redesign"
        details={[
          `mode: ${mode()}`,
          streaming() ? "streaming" : "idle",
          expanded() ? "expanded" : "compact",
          ...(lastDecision() ? [`decision: ${lastDecision()}`] : []),
        ]}
        controls={[
          { shortcut: "1", label: "streaming" },
          { shortcut: "2", label: "mode" },
          { shortcut: "3", label: "permission" },
          { shortcut: "4", label: "ctrl+o" },
          { shortcut: "r", label: "reset" },
          { shortcut: "esc", label: "back" },
        ]}
      />
    </box>
  )
}

export const claudeRedesignStory: Story = {
  id: "claude-redesign",
  title: "Claude Code desktop redesign",
  render: (context) => <ClaudeRedesignStory context={context} />,
}
