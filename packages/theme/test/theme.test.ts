import { expect, test } from "bun:test"
import { migrateV1, parseThemeDocument, resolveThemeDocument } from "../src/tui/index.js"
import type { ThemeV1Json } from "../src/tui/v1.js"

const source: ThemeV1Json = await Bun.file(
  new URL("../../tui/src/theme/assets/openmi.json", import.meta.url),
).json()
const migrated = migrateV1(source)
const v2Source = await Bun.file(new URL("../../tui/src/theme/assets/v2/openmi.json", import.meta.url)).json()
const v2Document = parseThemeDocument(v2Source, "openmi")

test.each(["light", "dark"] as const)("resolves %s v1 migrated themes with brand and border fallbacks", (mode) => {
  const theme = resolveThemeDocument(migrated, mode)
  expect("status" in theme.text).toBeFalse()
  expect(theme.hue.accent[800]).toBeDefined()
  expect(theme.hue.interactive[800]).toBeDefined()
  expect(theme.text.brand).toBeDefined()
  expect(theme.border.focused).toBeDefined()
  expect(theme.border.brand).toBeDefined()
})

test.each(["light", "dark"] as const)("resolves %s default v2 openmi theme with terracotta brand and transparent surface", (mode) => {
  const theme = resolveThemeDocument(v2Document, mode)
  expect(theme.background.base.a).toBe(0)
  expect(theme.surface("dialog").background.base.a).toBe(1)
  expect(theme.text.brand).toBeDefined()
  expect(theme.border.focused).toBeDefined()
  expect(theme.border.brand.equals(theme.text.brand)).toBeTrue()
})
