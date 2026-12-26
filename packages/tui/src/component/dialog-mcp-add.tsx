import { createSignal, Show } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { DialogPrompt } from "../ui/dialog-prompt"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { DialogMcp } from "./dialog-mcp"

function tokenize(input: string) {
  const tokens: string[] = []
  let current = ""
  let quote: string | undefined
  for (const char of input.trim()) {
    if (quote) {
      if (char === quote) quote = undefined
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) tokens.push(current)
      current = ""
      continue
    }
    current += char
  }
  if (current) tokens.push(current)
  return tokens
}

/** `/mcp add`: ask for a server name, then a URL (remote) or command (local). */
export function DialogMcpAdd() {
  const dialog = useDialog()
  const [name, setName] = createSignal<string>()
  return (
    <Show when={name()} fallback={<AddNamePrompt onNext={setName} onCancel={() => dialog.replace(() => <DialogMcp />)} />}>
      {(server) => <AddTargetPrompt server={server()} onCancel={() => dialog.replace(() => <DialogMcp />)} />}
    </Show>
  )
}

function AddNamePrompt(props: { onNext: (name: string) => void; onCancel: () => void }) {
  const toast = useToast()
  return (
    <DialogPrompt
      title="Add MCP server"
      subtitle="Name this MCP server"
      placeholder="Server name"
      onConfirm={(value) => {
        const trimmed = value.trim()
        if (!trimmed) return
        if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
          toast.show({
            title: "Add MCP server",
            message: "Use letters, digits, - or _ for the server name",
            variant: "error",
          })
          return
        }
        props.onNext(trimmed)
      }}
      onCancel={props.onCancel}
    />
  )
}

function AddTargetPrompt(props: { server: string; onCancel: () => void }) {
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const dialog = useDialog()
  const toast = useToast()

  const save = async (value: string) => {
    const target = value.trim()
    const config = /^https?:\/\//.test(target)
      ? { type: "remote" as const, url: target }
      : { type: "local" as const, command: tokenize(target) }
    if (config.type === "remote" && !URL.canParse(config.url)) {
      toast.show({ title: "Add MCP server", message: "Enter a valid URL or a command", variant: "error" })
      return
    }
    if (config.type === "local" && config.command.length === 0) {
      toast.show({ title: "Add MCP server", message: "Enter a URL or a command", variant: "error" })
      return
    }
    try {
      await client.api.experimental.mcp.add({
        server: props.server,
        config,
        location: { directory: location.ref?.directory ?? data.location.default().directory },
      })
      toast.show({ title: "Add MCP server", message: `Added ${props.server}`, variant: "success", duration: 3000 })
      dialog.replace(() => <DialogMcp initialServer={props.server} />)
    } catch (error) {
      toast.show({ title: "Add MCP server", message: errorMessage(error), variant: "error", duration: 6000 })
    }
  }

  return (
    <DialogPrompt
      title={`Add MCP server: ${props.server}`}
      subtitle="Enter a URL for a remote server, or a command for a local server"
      placeholder="https://example.com/mcp or npx -y server"
      onConfirm={(value) => void save(value)}
      onCancel={props.onCancel}
    />
  )
}
