import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Model } from "../../model.js"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"
import { Provider } from "../../provider.js"
import { OpenmiLanguageModel } from "./openmi-language-model.js"

export const ID = Provider.ID.openmi
export const PACKAGE = "@openmi/cloud"
export const DEFAULT_MODEL = "openmi-default"
const REFRESH_INTERVAL_MS = 5 * 60_000
const WATCH_INTERVAL = "10 seconds"
const CACHE_FILE = "models.json"

// Used when Openmi Cloud is unreachable and no cached catalog exists. Mirrors the backend defaults.
const FALLBACK_MODELS: OpenmiCloud.OpenmiModel[] = [
  { id: "openmi-default", label: "Openmi Default", context_window: 128000, supports_vision: true },
  { id: "openai/gpt-4o-mini", label: "GPT-4o Mini", context_window: 128000, supports_vision: true },
  { id: "openai/gpt-4o", label: "GPT-4o", context_window: 128000, supports_vision: true, paid_only: true },
  {
    id: "anthropic/claude-3.5-sonnet",
    label: "Claude 3.5 Sonnet",
    context_window: 200000,
    supports_vision: true,
    paid_only: true,
  },
]

/**
 * Openmi Cloud provider: the only model provider the CLI ships.
 *
 * Models come from `/functions/v1/models` (including the signed-in user's BYOK models) and inference
 * goes through `/functions/v1/chat` with our own tool loop (`allowed_tools: []` plus extra `tools`).
 */
export const OpenmiPlugin = define({
  id: "openmi.provider.cloud",
  effect: Effect.fn("OpenmiPlugin")(function* (ctx) {
    const state = {
      models: FALLBACK_MODELS.map(toModelInfo),
      tiers: buildTierMap(FALLBACK_MODELS),
    }

    yield* ctx.provider.transform((editor) => {
      editor.add({
        info: {
          id: ID,
          name: "Openmi",
          activation: "auto",
          package: Provider.aisdk(PACKAGE),
        },
        models: state.models,
      })
    })

    // Default new sessions to openmi/openmi-default unless the user configured another model.
    yield* ctx.model.transform((editor) => {
      if (editor.default.get()) return
      if (editor.get(ID, DEFAULT_MODEL)) editor.default.set(ID, DEFAULT_MODEL)
    })

    // The SDK hook only needs to satisfy the AI SDK bridge; the language hook below supplies the model.
    yield* ctx.aisdk.hook(
      "sdk",
      (evt) =>
        Effect.sync(() => {
          if (evt.package !== PACKAGE) return
          evt.sdk = {
            languageModel: (modelID: string) =>
              new OpenmiLanguageModel.Model(modelID, state.tiers.get(modelID) ?? "unknown"),
          }
        }),
      { providerID: ID },
    )
    yield* ctx.aisdk.hook(
      "language",
      (evt) =>
        Effect.sync(() => {
          const modelID = evt.model.modelID ?? evt.model.id
          evt.language = new OpenmiLanguageModel.Model(modelID, state.tiers.get(modelID) ?? "unknown")
        }),
      { providerID: ID },
    )

    let lastKey = ""
    let lastLoad = 0
    const refresh = Effect.fnUntraced(function* (force = false) {
      const key = yield* Effect.promise(credentialsKey)
      const now = Date.now()
      if (!force && key === lastKey && now - lastLoad < REFRESH_INTERVAL_MS) return
      lastKey = key
      lastLoad = now
      const remote = yield* Effect.promise(loadCatalog)
      state.tiers = buildTierMap(remote)
      const next = remote.map(toModelInfo)
      if (sameModels(state.models, next)) return
      state.models = next
      yield* ctx.provider.reload()
    })

    yield* refresh(true).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to refresh Openmi models", { cause })),
    )
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep(WATCH_INTERVAL).pipe(
          Effect.andThen(refresh()),
          Effect.catchCause((cause) => Effect.logWarning("failed to refresh Openmi models", { cause })),
        ),
      ),
    )
  }),
})

function toModelInfo(model: OpenmiCloud.OpenmiModel): Model.Info {
  const id = Model.ID.make(model.id)
  const defaults = Model.Info.default(ID, id)
  const context = typeof model.context_window === "number" && model.context_window > 0 ? model.context_window : 128_000
  const supportsVision = model.supports_vision !== false
  return {
    ...defaults,
    modelID: id,
    name: model.display_name || model.label || model.id,
    capabilities: {
      tools: true,
      input: supportsVision ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    limit: { context, output: Math.min(32_000, context) },
    variants: [],
    cost: [],
    status: "active",
    enabled: true,
  }
}

function buildTierMap(models: readonly OpenmiCloud.OpenmiModel[]): Map<string, string> {
  return new Map(
    models.map((model) => [
      model.id,
      model.is_byok ? "byok" : model.ultra_only || model.paid_only ? "paid" : "free_pool",
    ]),
  )
}

function sameModels(left: readonly Model.Info[], right: readonly Model.Info[]) {
  if (left.length !== right.length) return false
  return JSON.stringify(fingerprint(left)) === JSON.stringify(fingerprint(right))
}

function fingerprint(models: readonly Model.Info[]) {
  return models.map((model) => [model.id, model.name, model.limit.context, model.capabilities.input])
}

async function credentialsKey(): Promise<string> {
  try {
    const stat = await fs.stat(OpenmiCloud.credentialsPath())
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return "missing"
  }
}

function cachePath() {
  return path.join(Global.Path.cache, CACHE_FILE)
}

async function loadCatalog(): Promise<OpenmiCloud.OpenmiModel[]> {
  try {
    const remote = await OpenmiCloud.fetchModels()
    if (remote.length > 0) {
      await writeCache(remote)
      return remote
    }
  } catch {
    // Fall back to the cached catalog, then the bundled defaults.
  }
  const cached = await readCache()
  if (cached.length > 0) return cached
  return FALLBACK_MODELS
}

async function readCache(): Promise<OpenmiCloud.OpenmiModel[]> {
  try {
    const raw = await fs.readFile(cachePath(), "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is OpenmiCloud.OpenmiModel => {
      return Boolean(item && typeof item === "object" && typeof (item as OpenmiCloud.OpenmiModel).id === "string")
    })
  } catch {
    return []
  }
}

async function writeCache(models: OpenmiCloud.OpenmiModel[]): Promise<void> {
  try {
    const target = cachePath()
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, `${JSON.stringify(models, null, 2)}\n`)
  } catch {
    // The catalog cache is best effort.
  }
}
