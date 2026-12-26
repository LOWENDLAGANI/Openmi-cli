import { describe, expect, test } from "bun:test"
import { resolveAndParseConfig } from "@cloudflare/config"

const modes = ["dev", "production"] as const

describe("site deploy targets", () => {
  for (const mode of modes) {
    test(`${mode} pinned target matches the generated Worker config`, async () => {
      const targetFile = Bun.file(new URL(`../../../.github/release/targets/site/${mode}/worker.json`, import.meta.url))
      if (!(await targetFile.exists())) return
      const target = (await targetFile.json()) as Record<string, unknown>

      const parsed = await resolveAndParseConfig((await import("../cloudflare.config")).default, {
        isPreview: false,
        mode,
      })
      expect(parsed.success).toBe(true)
      if (!parsed.success) return

      // The build adds this manifest to the artifact after the config is resolved.
      const { manifest: _manifest, ...pinned } = target
      expect(JSON.parse(JSON.stringify(parsed.data.worker))).toEqual(pinned)
    })
  }
})
