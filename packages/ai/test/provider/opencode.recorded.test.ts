import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { ai } from "../../src/effect.js"
import { openmi } from "../../src/providers/openmi.js"
import { recordedTests } from "../recorded-test.js"
import { generateResponse } from "../lib/response.js"

const provider = openmi({ apiKey: process.env.OPENMI_API_KEY ?? "fixture" })
const recorded = recordedTests({ prefix: "openmi", provider: "openmi", requires: ["OPENMI_API_KEY"] })

// The cheapest model Openmi serves in each language format.
const cases = [
  ["chat-completions", provider.model("deepseek-v4.1-flash")],
  ["responses", provider.model("gpt-5-nano", { api: "responses" })],
  ["messages", provider.model("claude-haiku-5-5", { api: "messages" })],
  ["generate-content", provider.model("gemini-3.5-flash-lite", { api: "generate-content" })],
  ["interactions", provider.model("gemini-3.5-flash-lite", { api: "interactions" })],
] as const

describe("Openmi recorded", () => {
  for (const [api, model] of cases) {
    recorded.effect.with(`answers over ${api}`, { protocol: api, metadata: { model: model.id } }, () =>
      Effect.gen(function* () {
        const response = yield* generateResponse(
          ai.request({ model, prompt: "Reply with exactly one word: hello", maxTokens: 1024 }),
        )
        expect(response.text.toLowerCase()).toContain("hello")
      }),
    )
  }
})
