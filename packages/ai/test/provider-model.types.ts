import { ai } from "../src/effect.js"
import { Anthropic } from "../src/providers/anthropic.js"
import { CloudflareAIGateway } from "../src/providers/cloudflare-ai-gateway.js"
import { Google } from "../src/providers/google.js"
import { Groq } from "../src/providers/groq.js"
import { OpenAI } from "../src/providers/openai.js"
import { OpenAICompatible } from "../src/providers/openai-compatible.js"
import { OpenRouter } from "../src/providers/openrouter.js"
import { VercelAIGateway } from "../src/providers/vercel-ai-gateway.js"
import { XAI } from "../src/providers/xai.js"
import type { NativeOptionsOf } from "../src/schema/index.js"

OpenAI.model("gpt-5")
OpenAI.openai().model("gpt-5", { api: "chat-completions" })
OpenAI.openai().image("gpt-image-1", { api: "openai-images" })
Anthropic.model("claude-sonnet-4-6")
Google.model("gemini-2.5-flash")
Groq.model("llama-3.3-70b-versatile")
OpenRouter.openrouter().decision("openai/gpt-5", { api: "system-one" })
XAI.model("grok-4")

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

OpenAI.model("gpt-5", { apiKey: "key" })
Anthropic.model("claude-sonnet-4-6", { apiKey: "key" })

// @ts-expect-error OpenAI-compatible models still require a base URL.
OpenAICompatible.model("model")

const groqConfig: Groq.Settings = { apiKey: "key" }
const xaiConfig: XAI.Settings = { apiKey: "key" }
const gatewayConfig: VercelAIGateway.Settings = { apiKey: "key" }
const compatibleConfig: OpenAICompatible.Settings = { baseURL: "https://example.com/v1" }

Groq.groq(groqConfig)
XAI.xai(xaiConfig)
VercelAIGateway.vercelAIGateway(gatewayConfig)
OpenAICompatible.openaiCompatible(compatibleConfig)

const cfMessages = CloudflareAIGateway.cloudflareAIGateway({ accountId: "acc" }).model("claude-opus-5-5", {
  api: "messages",
})
true satisfies Same<NativeOptionsOf<typeof cfMessages>, Anthropic.AnthropicNativeOptionsInput>
ai.request({ model: cfMessages, prompt: "hi", native: { thinking: { type: "adaptive" } } })
// @ts-expect-error Cloudflare AI Gateway messages takes Anthropic options, not arbitrary thinking values.
ai.request({ model: cfMessages, prompt: "hi", native: { thinking: 123 } })
