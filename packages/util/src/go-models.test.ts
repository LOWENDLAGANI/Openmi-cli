import { describe, expect, test } from "bun:test"
import { firstAllowedGoModel } from "./go-models.js"

const ref = (item: { providerID: string; modelID: string; status?: string }) => item

describe("firstAllowedGoModel", () => {
  test("skips a model that needs Global regions and returns the next Go model", () => {
    const models = [
      { providerID: "openmi-go", modelID: "deepseek-v4-pro" },
      { providerID: "openmi", modelID: "big-pickle" },
      { providerID: "openmi-go", modelID: "kimi-k3" },
    ]

    expect(firstAllowedGoModel(models, ref)).toBe(models[2]!)
  })

  test("skips deprecated models", () => {
    const models = [
      { providerID: "openmi-go", modelID: "old-go", status: "deprecated" },
      { providerID: "openmi-go", modelID: "new-go", status: "active" },
    ]

    expect(firstAllowedGoModel(models, ref)).toBe(models[1]!)
  })

  test("returns nothing when every Go model needs Global regions", () => {
    const models = [
      { providerID: "openmi-go", modelID: "deepseek-v4-pro" },
      { providerID: "openmi-go", modelID: "deepseek-v4-flash" },
      { providerID: "openmi", modelID: "big-pickle" },
    ]

    expect(firstAllowedGoModel(models, ref)).toBeUndefined()
    expect(firstAllowedGoModel([{ providerID: "anthropic", modelID: "claude-sonnet-5" }], ref)).toBeUndefined()
  })
})
