import { createMemo, createResource, For } from "solid-js"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useTheme } from "../context/theme"
import { useTuiApp } from "../context/runtime"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { describeOS, describeTerminal } from "../util/system"

type CheckStatus = "ok" | "warn" | "fail" | "info"

/** `/doctor`: checks the connection, model, agents, skills, MCP, and config sources. */
export function DialogDoctor() {
  const client = useClient()
  const data = useData()
  const local = useLocal()
  const location = useLocation()
  const app = useTuiApp()
  const theme = useTheme().surface("dialog")
  const dialog = useDialog()
  dialog.setSize("large")
  const ref = () => location.ref ?? data.location.default()
  const [account] = createResource(() =>
    OpenmiCloud.readCredentials().then(
      (creds) => (creds ? { signedIn: true as const, label: creds.email || creds.user_id || "Signed in" } : { signedIn: false as const }),
      () => ({ signedIn: false as const }),
    ),
  )

  const checks = createMemo(() => {
    const current = ref()
    const rows: Array<{ label: string; status: CheckStatus; detail: string }> = []
    const auth = account()
    rows.push({
      label: "Account",
      status: auth === undefined ? "info" : auth.signedIn ? "ok" : "warn",
      detail:
        auth === undefined
          ? "Checking Openmi Cloud credentials…"
          : auth.signedIn
            ? `${auth.label} (Openmi Cloud)`
            : "Not signed in — run `openmi login`",
    })
    const connection = client.connection.status()
    rows.push({
      label: "Server",
      status: connection === "connected" ? "ok" : "fail",
      detail: connection === "connected" ? "Connected" : `Connection is ${connection}`,
    })
    const model = local.model.current()
    const available = model ? local.model.available(model) : false
    rows.push({
      label: "Model",
      status: model && available ? "ok" : "fail",
      detail: model
        ? available
          ? `${model.providerID}/${model.modelID}`
          : `${model.providerID}/${model.modelID} is not available here`
        : "No model selected — run /model",
    })
    const agent = local.agent.current()
    rows.push({
      label: "Agent",
      status: agent ? "ok" : "fail",
      detail: agent ? `${agent.id}${agent.mode ? ` (${agent.mode})` : ""}` : "No primary agent loaded",
    })
    const skills = data.location.skill.list(current)
    rows.push({
      label: "Skills",
      status: "ok",
      detail:
        skills === undefined
          ? "Not loaded yet"
          : skills.length
            ? `${skills.length} loaded`
            : "None loaded — run /skills to add one",
    })
    const mcp = data.location.mcp.server.list(current) ?? []
    const mcpProblems = mcp.filter((server) => server.status.status === "failed" || server.status.status === "needs_auth")
    rows.push({
      label: "MCP",
      status: mcpProblems.length ? "warn" : "ok",
      detail: mcp.length
        ? `${mcp.length} configured${mcpProblems.length ? `, ${mcpProblems.length} need attention (${mcpProblems.map((server) => server.name).join(", ")})` : ""} — /mcp`
        : "No servers configured — /mcp add",
    })
    const configs = data.location.config.list(current) ?? []
    const documents = configs.filter((entry) => entry.type === "document").length
    rows.push({
      label: "Config",
      status: documents ? "ok" : "warn",
      detail: documents ? `${documents} config source${documents === 1 ? "" : "s"} loaded` : "No config sources loaded",
    })
    rows.push({ label: "Version", status: "info", detail: `${app.version} (${app.channel})` })
    rows.push({ label: "System", status: "info", detail: `${describeOS()} · ${describeTerminal()}` })
    return rows
  })

  const color = (status: CheckStatus) => {
    if (status === "ok") return theme.text.feedback.success.base
    if (status === "warn") return theme.text.feedback.warning.base
    if (status === "fail") return theme.text.feedback.error.base
    return theme.text.muted
  }
  const icon = (status: CheckStatus) => (status === "ok" ? "✓" : status === "warn" ? "!" : status === "fail" ? "✗" : "·")
  const problems = () => checks().filter((check) => check.status === "fail" || check.status === "warn").length

  return (
    <DialogLayout
      header={<DialogHeader title="Doctor" description="Check your Openmi setup" />}
      footer={{ children: <text fg={problems() ? theme.text.feedback.warning.base : theme.text.feedback.success.base}>{problems() ? `${problems()} item${problems() === 1 ? "" : "s"} need attention` : "Everything looks good"}</text> }}
    >
      <box gap={0}>
        <For each={checks()}>
          {(check) => (
            <box flexDirection="row" gap={1}>
              <text fg={color(check.status)} width={2} flexShrink={0}>
                {icon(check.status)}
              </text>
              <text fg={theme.text.muted} width={10} flexShrink={0}>
                {check.label}
              </text>
              <text fg={theme.text.base} wrapMode="word" flexGrow={1} minWidth={0}>
                {check.detail}
              </text>
            </box>
          )}
        </For>
      </box>
    </DialogLayout>
  )
}
