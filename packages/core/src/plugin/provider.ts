import type { PluginInternal } from "./internal.js"
import { OpenmiPlugin } from "./provider/openmi.js"

// Openmi Cloud is the only model provider the CLI ships. BYOK providers are configured on
// openmi.space/provider and served through Openmi Cloud as `byok:*` models.
export const ProviderPlugins: PluginInternal.InternalPlugin[] = [OpenmiPlugin]
