import { createEffect, createSignal, on } from "solid-js"
import { useConfig } from "../config"
import { useArgs } from "./args"
import { createSimpleContext } from "./helper"

export type PermissionMode = "prompt" | "autoaccept"

export const { use: usePermission, provider: PermissionProvider } = createSimpleContext({
  name: "Permission",
  init: () => {
    const args = useArgs()
    const config = useConfig()
    const [override, setOverride] = createSignal<PermissionMode>()
    createEffect(
      on(
        () => config.data.session.permissions,
        () => setOverride(undefined),
        { defer: true },
      ),
    )
    return {
      get mode(): PermissionMode {
        return override() ?? (args.auto ? "autoaccept" : config.data.session.permissions)
      },
      set(next: PermissionMode) {
        setOverride(next)
      },
    }
  },
})
