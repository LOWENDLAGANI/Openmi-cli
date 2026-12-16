// Shared BYOK helpers: AES-256-GCM key encryption/decryption, masking,
// SSRF-safe provider base URL validation, and BYOK model ID formatting.

export interface ByokModelEntry {
  id: string;
  display_name?: string;
  context_window?: number;
}

export interface UserProviderRow {
  id: string;
  user_id: string;
  name: string;
  preset: string;
  base_url: string;
  api_key_enc: string;
  api_key_hint: string;
  models: ByokModelEntry[];
  is_free_api?: boolean;
  free_api_enabled?: boolean;
  free_api_priority?: number;
  free_api_model?: string | null;
  free_api_context_window?: number;
  cooldown_until?: string | null;
  last_error?: string | null;
  created_at: string;
  updated_at: string;
}

export interface FreeApiPreset {
  id: string;
  label: string;
  base_url: string;
  default_model: string;
  context_window: number;
  key_url: string;
  hint: string;
}

export const BYOK_MODEL_PREFIX = "byok:";
export const FREE_API_AUTO_MODEL_ID = "byok:free-api:auto";
export const FREE_API_COOLDOWN_MS = 60_000;

export const FREE_API_PRESETS: FreeApiPreset[] = [
  {
    id: "gemini",
    label: "Google Gemini",
    base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
    default_model: "gemini-2.5-flash",
    context_window: 1_000_000,
    key_url: "https://aistudio.google.com/apikey",
    hint: "Free tier via Google AI Studio (1M context)",
  },
  {
    id: "groq",
    label: "Groq",
    base_url: "https://api.groq.com/openai/v1",
    default_model: "llama-3.3-70b-versatile",
    context_window: 32_768,
    key_url: "https://console.groq.com/keys",
    hint: "Ultra-fast free tier (Llama 3.3 70B)",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    base_url: "https://openrouter.ai/api/v1",
    default_model: "openrouter/free",
    context_window: 128_000,
    key_url: "https://openrouter.ai/keys",
    hint: "Free community models router",
  },
  {
    id: "mistral",
    label: "Mistral",
    base_url: "https://api.mistral.ai/v1",
    default_model: "mistral-small-latest",
    context_window: 32_768,
    key_url: "https://console.mistral.ai/api-keys",
    hint: "Free La Plateforme experiment tier",
  },
  {
    id: "cerebras",
    label: "Cerebras",
    base_url: "https://api.cerebras.ai/v1",
    default_model: "llama-3.3-70b",
    context_window: 65_536,
    key_url: "https://cloud.cerebras.ai",
    hint: "High-speed free inference tier",
  },
  {
    id: "sambanova",
    label: "SambaNova",
    base_url: "https://api.sambanova.ai/v1",
    default_model: "Meta-Llama-3.3-70B-Instruct",
    context_window: 16_384,
    key_url: "https://cloud.sambanova.ai/apis",
    hint: "Free developer tier (Llama 3.3 70B)",
  },
];

export const PROVIDER_PRESETS: Record<string, { label: string; base_url: string }> = {
  gemini: { label: "Google Gemini", base_url: "https://generativelanguage.googleapis.com/v1beta/openai" },
  openrouter: { label: "OpenRouter", base_url: "https://openrouter.ai/api/v1" },
  openai: { label: "OpenAI", base_url: "https://api.openai.com/v1" },
  deepseek: { label: "DeepSeek", base_url: "https://api.deepseek.com/v1" },
  groq: { label: "Groq", base_url: "https://api.groq.com/openai/v1" },
  mistral: { label: "Mistral", base_url: "https://api.mistral.ai/v1" },
  cerebras: { label: "Cerebras", base_url: "https://api.cerebras.ai/v1" },
  sambanova: { label: "SambaNova", base_url: "https://api.sambanova.ai/v1" },
  custom: { label: "Custom OpenAI-Compatible", base_url: "" },
};

export function isFreeApiAutoModel(raw: string): boolean {
  return raw.trim() === FREE_API_AUTO_MODEL_ID;
}

export function formatByokModelId(providerId: string, modelId: string): string {
  return `${BYOK_MODEL_PREFIX}${providerId}:${modelId}`;
}

export function parseByokModelId(
  raw: string,
): { providerId: string; upstreamModel: string } | null {
  if (!raw.startsWith(BYOK_MODEL_PREFIX)) return null;
  const rest = raw.slice(BYOK_MODEL_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return null;
  const providerId = rest.slice(0, sep).trim();
  const upstreamModel = rest.slice(sep + 1).trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(providerId)) {
    return null;
  }
  if (!upstreamModel) return null;
  return { providerId, upstreamModel };
}

export function maskApiKey(rawKey: string): string {
  const key = rawKey.trim();
  if (key.length <= 8) return "••••••••";
  const prefix = key.slice(0, Math.min(6, key.length - 4));
  const suffix = key.slice(-4);
  return `${prefix}••••${suffix}`;
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  // IPv4 literal checks (loopback, RFC1918, link-local/metadata, CGNAT, unspecified)
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  // IPv6 private/link-local/loopback literals
  if (host.includes(":")) {
    if (
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80") ||
      host.startsWith("::ffff:")
    ) {
      return true;
    }
  }
  return false;
}

export function validateProviderBaseUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "Base URL is required." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, error: "Base URL must be a valid HTTPS URL (e.g. https://openrouter.ai/api/v1)." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Base URL must use https://." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Base URL must not contain embedded credentials." };
  }
  if (isBlockedHost(parsed.hostname)) {
    return { ok: false, error: "Private, loopback, and internal hostnames are not allowed." };
  }
  const normalized = parsed.toString().replace(/\/+$/, "");
  return { ok: true, url: normalized };
}

export function normalizeByokModels(raw: unknown): ByokModelEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ByokModelEntry[] = [];
  for (const item of raw) {
    if (out.length >= 30) break;
    if (typeof item === "string") {
      const id = item.trim().slice(0, 160);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, context_window: 128_000 });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim().slice(0, 160) : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName =
      typeof obj.display_name === "string" ? obj.display_name.trim().slice(0, 80) : "";
    const ctxRaw = Number(obj.context_window);
    const contextWindow =
      Number.isFinite(ctxRaw) && ctxRaw >= 1000 && ctxRaw <= 10_000_000
        ? Math.floor(ctxRaw)
        : 128_000;
    out.push({
      id,
      ...(displayName ? { display_name: displayName } : {}),
      context_window: contextWindow,
    });
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function getAesKey(): Promise<CryptoKey> {
  const secret = (Deno.env.get("BYOK_ENCRYPTION_KEY") ?? "").trim();
  if (!secret) {
    throw new Error(
      "BYOK encryption is not configured on the server (missing BYOK_ENCRYPTION_KEY secret).",
    );
  }
  // Derive a consistent 256-bit AES key via SHA-256 so any high-entropy secret format works.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptApiKey(plaintext: string): Promise<string> {
  const key = await getAesKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext)),
  );
  return `v1:${bytesToBase64(iv)}:${bytesToBase64(ct)}`;
}

export async function decryptApiKey(encoded: string): Promise<string> {
  const parts = encoded.split(":");
  if (parts.length !== 3 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted API key format.");
  }
  const key = await getAesKey();
  const iv = new Uint8Array(base64ToBytes(parts[1]));
  const ct = new Uint8Array(base64ToBytes(parts[2]));
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return new TextDecoder().decode(plainBuf);
}

function estimateMessageTokens(msg: Record<string, unknown>): number {
  let chars = 16; // role + framing overhead
  const content = msg.content;
  if (typeof content === "string") {
    chars += content.length;
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if (typeof p.text === "string") chars += p.text.length;
        else chars += 200; // image or structured part rough budget
      }
    }
  }
  if (Array.isArray(msg.tool_calls)) {
    chars += JSON.stringify(msg.tool_calls).length;
  }
  return Math.max(4, Math.ceil(chars / 4));
}

/**
 * Smart middle-trimming for Free API failover:
 * Preserves leading system instructions and the most recent conversation turns
 * (keeping assistant tool_calls + following tool result groups intact), while
 * dropping older messages in the middle when the conversation exceeds the
 * target provider's context window budget.
 */
export function trimMessagesForContextWindow(
  messages: Array<Record<string, unknown>>,
  contextWindow: number,
): { messages: Array<Record<string, unknown>>; trimmed: boolean; droppedCount: number } {
  const safeWindow = Number.isFinite(contextWindow) && contextWindow >= 4096
    ? Math.floor(contextWindow)
    : 32_768;
  // Reserve headroom for tool schemas (~2000 tokens) and model output (~25% or min 2048 tokens)
  const reserve = Math.max(2048, Math.min(8192, Math.floor(safeWindow * 0.25)));
  const maxInputTokens = Math.max(2048, safeWindow - reserve);

  const costs = messages.map(estimateMessageTokens);
  const totalTokens = costs.reduce((a, b) => a + b, 0);
  if (totalTokens <= maxInputTokens || messages.length <= 2) {
    return { messages, trimmed: false, droppedCount: 0 };
  }

  // 1. Keep leading system messages (main instructions).
  let headEnd = 0;
  let usedTokens = 0;
  while (headEnd < messages.length && messages[headEnd]?.role === "system") {
    usedTokens += costs[headEnd];
    headEnd++;
  }

  // 2. Group the remaining messages into atomic units so an assistant message
  //    with tool_calls is never separated from its subsequent tool result messages.
  const units: Array<{ start: number; end: number; tokens: number }> = [];
  let i = headEnd;
  while (i < messages.length) {
    let end = i + 1;
    let unitTokens = costs[i];
    if (messages[i]?.role === "assistant" && Array.isArray(messages[i]?.tool_calls)) {
      while (end < messages.length && messages[end]?.role === "tool") {
        unitTokens += costs[end];
        end++;
      }
    }
    units.push({ start: i, end, tokens: unitTokens });
    i = end;
  }

  // 3. Always keep the most recent unit(s) from the end while within budget.
  const noticeTokens = 28;
  let remaining = maxInputTokens - usedTokens - noticeTokens;
  let keepFromUnit = units.length;
  for (let u = units.length - 1; u >= 0; u--) {
    const unit = units[u];
    // Always keep at least the final unit (the user's current turn).
    if (u === units.length - 1 || unit.tokens <= remaining) {
      remaining -= unit.tokens;
      keepFromUnit = u;
    } else {
      break;
    }
  }

  if (keepFromUnit <= 0) {
    return { messages, trimmed: false, droppedCount: 0 };
  }

  const tailStartIdx = units[keepFromUnit].start;
  const droppedCount = tailStartIdx - headEnd;
  if (droppedCount <= 0) {
    return { messages, trimmed: false, droppedCount: 0 };
  }

  const out: Array<Record<string, unknown>> = [
    ...messages.slice(0, headEnd),
    {
      role: "system",
      content: `[Auto-Failover: ${droppedCount} older message(s) in the middle were trimmed to fit this backup provider's ${safeWindow.toLocaleString()}-token context window. Main instructions and recent messages were preserved.]`,
    },
    ...messages.slice(tailStartIdx),
  ];

  return { messages: out, trimmed: true, droppedCount };
}
