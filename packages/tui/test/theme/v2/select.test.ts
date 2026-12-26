import { expect, test } from "bun:test"
import { selectTheme, selectThemeMode, supportsThemeMode, themeModes } from "@opencode/theme/tui"
import { getOpenmiClassicTheme } from "../../../src/theme"

test("selects complete light and dark themes independently", () => {
  const light = selectTheme(getOpenmiClassicTheme(), "light")
  const dark = selectTheme(getOpenmiClassicTheme(), "dark")
  expect(selectTheme(getOpenmiClassicTheme())).toEqual(light)
  expect(light.hue).toEqual(getOpenmiClassicTheme().light.hue)
  expect(dark.text).toEqual(getOpenmiClassicTheme().base.text)
  expect(dark.hue).toEqual(getOpenmiClassicTheme().dark.hue)
  expect(selectThemeMode(getOpenmiClassicTheme(), "dark")).toEqual({ theme: dark, mode: "dark" })
})

test("selects the available mode when the requested mode is missing", () => {
  const lightOnly = { base: getOpenmiClassicTheme().base, light: getOpenmiClassicTheme().light } as const
  const darkOnly = { base: getOpenmiClassicTheme().base, dark: getOpenmiClassicTheme().dark } as const

  expect(themeModes(lightOnly)).toEqual(["light"])
  expect(themeModes(darkOnly)).toEqual(["dark"])
  expect(supportsThemeMode(lightOnly, "light")).toBeTrue()
  expect(supportsThemeMode(lightOnly, "dark")).toBeFalse()
  expect(selectThemeMode(lightOnly, "dark")).toEqual({ theme: selectTheme(getOpenmiClassicTheme(), "light"), mode: "light" })
  expect(selectThemeMode(darkOnly, "light")).toEqual({ theme: selectTheme(getOpenmiClassicTheme(), "dark"), mode: "dark" })
})
