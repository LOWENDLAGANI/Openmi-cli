import { createMemo, createSignal, onMount } from "solid-js"
import { useConfig } from "../config"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { usePermission } from "../context/permission"
import { useTheme } from "../context/theme"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useToast } from "../ui/toast"

type SavedRule = Awaited<ReturnType<ReturnType<typeof useClient>["api"]["permission"]["saved"]["list"]>>[number]

/** `/permissions`: switch between asking and auto-accepting, and manage saved "always allow" rules. */
export function DialogPermissions() {
  const config = useConfig()
  const client = useClient()
  const data = useData()
  const permission = usePermission()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const [saved, setSaved] = createSignal<SavedRule[]>([])
  const [savedError, setSavedError] = createSignal<string>()

  const loadSaved = async () => {
    try {
      const projectID = data.location.info()?.project.id
      const rules = await client.api.permission.saved.list(projectID ? { projectID } : undefined)
      setSaved(rules)
      setSavedError(undefined)
    } catch (error) {
      setSavedError(error instanceof Error ? error.message : String(error))
    }
  }
  onMount(() => void loadSaved())

  const mode = () => (config.data.session.permissions === "autoaccept" ? "autoaccept" : "prompt")
  const setMode = async (next: "prompt" | "autoaccept") => {
    if (mode() === next) return
    try {
      await config.update((draft) => {
        draft.session = { ...draft.session, permissions: next }
      })
      toast.show({
        message: next === "autoaccept" ? "Permissions will be auto-accepted" : "Permission requests will ask first",
        variant: "success",
        duration: 3000,
      })
    } catch (error) {
      toast.error(error)
    }
  }
  const removeSaved = async (rule: SavedRule) => {
    try {
      await client.api.permission.saved.remove({ id: rule.id })
      setSaved((current) => current.filter((item) => item.id !== rule.id))
      toast.show({ message: `Removed saved rule for ${rule.action}`, variant: "success", duration: 3000 })
    } catch (error) {
      toast.error(error)
    }
  }

  const options = createMemo<DialogSelectOption<string>[]>(() => [
    {
      title: "Ask before actions",
      description: "Prompt whenever a tool needs permission",
      value: "mode:prompt",
      current: mode() === "prompt",
      footer: mode() === "prompt" ? "current" : undefined,
      category: "Mode",
    },
    {
      title: "Auto-accept permissions",
      description: "Allow tool calls unless a rule denies them",
      value: "mode:autoaccept",
      current: mode() === "autoaccept",
      footer: mode() === "autoaccept" ? "current" : undefined,
      category: "Mode",
    },
    ...saved().map((rule) => ({
      title: `${rule.action}: ${rule.resource}`,
      description: "Saved allow rule — press enter to remove",
      value: `saved:${rule.id}`,
      category: "Saved rules",
      searchText: `${rule.action} ${rule.resource}`,
    })),
    ...(savedError()
      ? [
          {
            title: "Could not load saved rules",
            description: savedError()!,
            value: "saved:error",
            disabled: true,
          },
        ]
      : []),
  ])

  return (
    <DialogSelect
      title="Permissions"
      options={options()}
      renderFilter={false}
      footer={
        <text fg={theme.text.muted}>
          {permission.mode === "autoaccept" && mode() !== "autoaccept"
            ? "Auto-accept is forced on by --auto for this session"
            : `${saved().length} saved allow rule${saved().length === 1 ? "" : "s"}`}
        </text>
      }
      onSelect={(option) => {
        if (option.value === "mode:prompt") return void setMode("prompt")
        if (option.value === "mode:autoaccept") return void setMode("autoaccept")
        if (option.value.startsWith("saved:")) {
          const rule = saved().find((item) => `saved:${item.id}` === option.value)
          if (rule) void removeSaved(rule)
        }
      }}
    />
  )
}
