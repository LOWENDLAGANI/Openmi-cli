import { getSupabaseConfig, maskApiKey, readBody, requireAdminAuth, sendJson, supabaseFetch } from "./_supabase.js";

const DEFAULT_PAYMENT_LINK = "https://sociabuzz.com/minetallestmc/tribe";

const DEFAULT_MODELS = [
  { id: "openmi-default", label: "Openmi Default", context_window: 128000, credit_cost: 3, token_multiplier: 1.0, paid_only: false },
  { id: "openai/gpt-4o-mini", label: "GPT-4o Mini", context_window: 128000, credit_cost: 2, token_multiplier: 1.0, paid_only: false },
  { id: "openai/gpt-4o", label: "GPT-4o", context_window: 128000, credit_cost: 3, token_multiplier: 8.0, paid_only: true },
  { id: "anthropic/claude-3.5-sonnet", label: "Claude 3.5 Sonnet", context_window: 200000, credit_cost: 3, token_multiplier: 10.0, paid_only: true },
];

async function fetchRow() {
  const rows = await supabaseFetch("/rest/v1/app_settings?id=eq.1&select=*");
  if (Array.isArray(rows) && rows.length > 0) return rows[0];
  const inserted = await supabaseFetch("/rest/v1/app_settings", {
    method: "POST",
    headers: { Prefer: "return=representation,resolution=merge-duplicates" },
    body: JSON.stringify({ id: 1 }),
  });
  return Array.isArray(inserted) ? inserted[0] : inserted;
}

const MAX_MODEL_FALLBACKS = 10;

// Normalizes the catalog. `existing` is the currently stored catalog so a blank per-model
// `api_key` keeps the previously saved key (keys are never sent back to the browser).
function normalizeModels(list, existing = []) {
  if (!Array.isArray(list) || list.length === 0) return DEFAULT_MODELS;
  const existingById = new Map(
    (Array.isArray(existing) ? existing : [])
      .filter((m) => m && typeof m.id === "string")
      .map((m) => [m.id.trim(), m]),
  );
  return list
    .filter((m) => m && typeof m.id === "string" && m.id.trim())
    .map((m) => {
      const id = m.id.trim();
      const prev = existingById.get(id);
      let apiKey = typeof m.api_key === "string" ? m.api_key.trim() : "";
      if (m.clear_api_key === true) apiKey = "";
      else if (!apiKey) apiKey = String(prev?.api_key || "");
      const baseUrl = typeof m.base_url === "string" ? m.base_url.trim().replace(/\/+$/, "") : "";

      const prevFallbacks = Array.isArray(prev?.fallbacks) ? prev.fallbacks : [];
      const rawFallbacks = Array.isArray(m.fallbacks) ? m.fallbacks : [];
      const fallbacks = rawFallbacks
        .filter((fb) => fb && typeof fb.model === "string" && fb.model.trim())
        .slice(0, MAX_MODEL_FALLBACKS)
        .map((fb, fbIdx) => {
          const origIdx =
            typeof fb._orig_idx === "number" && Number.isInteger(fb._orig_idx) && fb._orig_idx >= 0
              ? fb._orig_idx
              : fbIdx;
          const prevFb = prevFallbacks[origIdx];
          let fbApiKey = typeof fb.api_key === "string" ? fb.api_key.trim() : "";
          if (fb.clear_api_key === true) fbApiKey = "";
          else if (!fbApiKey) fbApiKey = String(prevFb?.api_key || "");
          const fbBaseUrl =
            typeof fb.base_url === "string" ? fb.base_url.trim().replace(/\/+$/, "") : "";
          return {
            model: fb.model.trim(),
            base_url: /^https?:\/\//i.test(fbBaseUrl) ? fbBaseUrl : "",
            api_key: fbApiKey,
          };
        });

      return {
        id,
        label: String(m.label || m.display_name || m.id).trim(),
        display_name: String(m.display_name || "").trim(),
        description: String(m.description || "").trim().slice(0, 140),
        base_url: /^https?:\/\//i.test(baseUrl) ? baseUrl : "",
        api_key: apiKey,
        fallbacks,
        _rest: m,
      };
    })
    .map(({ _rest: m, ...base }) => ({
      ...base,
      context_window: Math.max(1000, Math.floor(Number(m.context_window) || 128000)),
      credit_cost:
        typeof m.credit_cost === "number" && Number.isFinite(m.credit_cost) && m.credit_cost >= 0
          ? Math.floor(m.credit_cost)
          : 3,
      token_multiplier:
        typeof m.token_multiplier === "number" && Number.isFinite(m.token_multiplier) && m.token_multiplier >= 0
          ? Number(m.token_multiplier)
          : 1.0,
      paid_only: Boolean(m.paid_only),
    }));
}

// Public/admin-safe view of a model: secrets are replaced by `has_api_key` + masked preview.
function publicModel(m) {
  const { api_key, fallbacks, ...rest } = m;
  const key = String(api_key || "");
  const safeFallbacks = (Array.isArray(fallbacks) ? fallbacks : [])
    .slice(0, MAX_MODEL_FALLBACKS)
    .map((fb) => {
      const { api_key: fbKey, ...fbRest } = fb;
      const k = String(fbKey || "");
      return { ...fbRest, has_api_key: k.length > 0, api_key_masked: maskApiKey(k) };
    });
  return {
    ...rest,
    has_api_key: key.length > 0,
    api_key_masked: maskApiKey(key),
    fallbacks: safeFallbacks,
  };
}

function formatSettings(row, supabaseUrl) {
  const apiKey = String(row?.llm_api_key || "");
  return {
    supabase_url: supabaseUrl,
    ai_enabled: row?.ai_enabled !== false,
    llm_base_url: row?.llm_base_url || "https://openrouter.ai/api/v1",
    has_api_key: apiKey.trim().length > 0,
    llm_api_key_masked: maskApiKey(apiKey),
    llm_default_model: row?.llm_default_model || "openai/gpt-4o-mini",
    credit_cost: typeof row?.credit_cost === "number" ? row.credit_cost : 3,
    starter_credits: typeof row?.starter_credits === "number" ? row.starter_credits : 6,
    free_daily_credits: typeof row?.free_daily_credits === "number" ? row.free_daily_credits : 6,
    paid_daily_credits: typeof row?.paid_daily_credits === "number" ? row.paid_daily_credits : 15,
    free_daily_token_limit: typeof row?.free_daily_token_limit === "number" ? row.free_daily_token_limit : 150000,
    paid_daily_token_limit: typeof row?.paid_daily_token_limit === "number" ? row.paid_daily_token_limit : 5000000,
    free_daily_quota: typeof row?.free_daily_quota === "number" ? row.free_daily_quota : 0,
    free_starter_quota: typeof row?.free_starter_quota === "number" ? row.free_starter_quota : 1000000,
    paid_daily_quota: typeof row?.paid_daily_quota === "number" ? row.paid_daily_quota : 5000000,
    ultra_daily_quota: typeof row?.ultra_daily_quota === "number" ? row.ultra_daily_quota : 15000000,
    pass_15_quota: typeof row?.pass_15_quota === "number" ? row.pass_15_quota : 2500000,
    pass_30_quota: typeof row?.pass_30_quota === "number" ? row.pass_30_quota : 5000000,
    ultra_30_quota: typeof row?.ultra_30_quota === "number" ? row.ultra_30_quota : 15000000,
    coin_quota_units: typeof row?.coin_quota_units === "number" ? row.coin_quota_units : 250000,
    default_token_multiplier:
      typeof row?.default_token_multiplier === "number" ? row.default_token_multiplier : 1.0,
    cogs_usd_per_million_units:
      typeof row?.cogs_usd_per_million_units === "number" ? Number(row.cogs_usd_per_million_units) : 0.5,
    myr_per_usd: typeof row?.myr_per_usd === "number" ? Number(row.myr_per_usd) : 4.45,
    free_max_steps: typeof row?.free_max_steps === "number" ? row.free_max_steps : 40,
    paid_max_steps: typeof row?.paid_max_steps === "number" ? row.paid_max_steps : 70,
    pass_duration_minutes: typeof row?.pass_duration_minutes === "number" ? row.pass_duration_minutes : 60,
    free_rpm: typeof row?.free_rpm === "number" ? row.free_rpm : 30,
    paid_rpm: typeof row?.paid_rpm === "number" ? row.paid_rpm : 60,
    free_burst_10s: typeof row?.free_burst_10s === "number" ? row.free_burst_10s : 10,
    paid_burst_10s: typeof row?.paid_burst_10s === "number" ? row.paid_burst_10s : 20,
    free_tpm: typeof row?.free_tpm === "number" ? row.free_tpm : 400000,
    paid_tpm: typeof row?.paid_tpm === "number" ? row.paid_tpm : 1000000,
    free_max_concurrency: typeof row?.free_max_concurrency === "number" ? row.free_max_concurrency : 3,
    paid_max_concurrency: typeof row?.paid_max_concurrency === "number" ? row.paid_max_concurrency : 6,
    free_max_input_tokens: typeof row?.free_max_input_tokens === "number" ? row.free_max_input_tokens : 100000,
    paid_max_input_tokens: typeof row?.paid_max_input_tokens === "number" ? row.paid_max_input_tokens : 180000,
    free_max_output_tokens: typeof row?.free_max_output_tokens === "number" ? row.free_max_output_tokens : 8192,
    paid_max_output_tokens: typeof row?.paid_max_output_tokens === "number" ? row.paid_max_output_tokens : 16384,
    ip_chat_rpm: typeof row?.ip_chat_rpm === "number" ? row.ip_chat_rpm : 90,
    global_chat_rpm: typeof row?.global_chat_rpm === "number" ? row.global_chat_rpm : 600,
    global_daily_token_limit:
      typeof row?.global_daily_token_limit === "number" ? row.global_daily_token_limit : 20000000,
    payment_link: row?.payment_link || DEFAULT_PAYMENT_LINK,
    topup_paused: Boolean(row?.topup_paused),
    referral_enabled: row?.referral_enabled !== false,
    referral_inviter_coins: Number(row?.referral_inviter_coins ?? 3),
    referral_invitee_coins: Number(row?.referral_invitee_coins ?? 3),
    pass_15_coin_cost: typeof row?.pass_15_coin_cost === "number" && row.pass_15_coin_cost > 0 ? row.pass_15_coin_cost : 15,
    pass_30_coin_cost: typeof row?.pass_30_coin_cost === "number" && row.pass_30_coin_cost > 0 ? row.pass_30_coin_cost : 29,
    ultra_30_coin_cost: typeof row?.ultra_30_coin_cost === "number" && row.ultra_30_coin_cost > 0 ? row.ultra_30_coin_cost : 89,
    sponsor_7d_price_myr: Number(row?.sponsor_7d_price_myr ?? 25),
    sponsor_14d_price_myr: Number(row?.sponsor_14d_price_myr ?? 45),
    sponsor_30d_price_myr: Number(row?.sponsor_30d_price_myr ?? 80),
    models: normalizeModels(row?.models, row?.models).map(publicModel),
    updated_at: row?.updated_at || null,
  };
}

export default async function handler(req, res) {
  try {
    if (!requireAdminAuth(req, res)) return;
    const { url: supabaseUrl } = getSupabaseConfig();

    if (req.method === "GET") {
      const row = await fetchRow();
      return sendJson(res, 200, formatSettings(row, supabaseUrl));
    }

    if (req.method === "POST" || req.method === "PATCH") {
      const body = await readBody(req);

      if (body.action === "test_llm") {
        const row = await fetchRow();
        const savedBaseUrl = String(row?.llm_base_url || "https://openrouter.ai/api/v1").replace(
          /\/+$/,
          "",
        );
        const requestedBaseUrl = typeof body.llm_base_url === "string" && body.llm_base_url.trim()
          ? body.llm_base_url.trim().replace(/\/+$/, "")
          : savedBaseUrl;
        if (!/^https:\/\//i.test(requestedBaseUrl)) {
          return sendJson(res, 400, { ok: false, error: "llm_base_url must be an https:// URL." });
        }
        const suppliedKey = typeof body.llm_api_key === "string" ? body.llm_api_key.trim() : "";
        // Never transmit the stored API key to a different (unsaved) host to prevent key exfiltration.
        if (!suppliedKey && requestedBaseUrl !== savedBaseUrl) {
          return sendJson(res, 400, {
            ok: false,
            error: "Provide an API key (or save the base URL first) when testing a different host.",
          });
        }
        const key = suppliedKey || String(row?.llm_api_key || "").trim();
        if (!key) {
          return sendJson(res, 400, { ok: false, error: "No API key configured to test." });
        }
        const t0 = Date.now();
        const probe = await fetch(`${requestedBaseUrl}/models`, {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(10000),
        });
        const latencyMs = Date.now() - t0;
        if (!probe.ok) {
          const errText = (await probe.text().catch(() => "")).slice(0, 240);
          return sendJson(res, 200, {
            ok: false,
            status: probe.status,
            latency_ms: latencyMs,
            error: errText || probe.statusText,
          });
        }
        return sendJson(res, 200, { ok: true, status: probe.status, latency_ms: latencyMs });
      }

      const patch = { updated_at: new Date().toISOString() };
      if (typeof body.ai_enabled === "boolean") patch.ai_enabled = body.ai_enabled;
      if (typeof body.topup_paused === "boolean") patch.topup_paused = body.topup_paused;
      if (typeof body.referral_enabled === "boolean") patch.referral_enabled = body.referral_enabled;
      if (body.referral_inviter_coins !== undefined) {
        patch.referral_inviter_coins = Math.max(0, Math.floor(Number(body.referral_inviter_coins) || 0));
      }
      if (body.referral_invitee_coins !== undefined) {
        patch.referral_invitee_coins = Math.max(0, Math.floor(Number(body.referral_invitee_coins) || 0));
      }
      if (body.pass_15_coin_cost !== undefined) {
        const v = Math.floor(Number(body.pass_15_coin_cost) || 0);
        if (v < 1) return sendJson(res, 400, { error: "pass_15_coin_cost must be >= 1" });
        patch.pass_15_coin_cost = v;
      }
      if (body.pass_30_coin_cost !== undefined) {
        const v = Math.floor(Number(body.pass_30_coin_cost) || 0);
        if (v < 1) return sendJson(res, 400, { error: "pass_30_coin_cost must be >= 1" });
        patch.pass_30_coin_cost = v;
      }
      for (const key of ["sponsor_7d_price_myr", "sponsor_14d_price_myr", "sponsor_30d_price_myr"]) {
        if (body[key] !== undefined) {
          const v = Math.round(Number(body[key]) * 100) / 100;
          if (!Number.isFinite(v) || v <= 0) return sendJson(res, 400, { error: `${key} must be > 0` });
          patch[key] = v;
        }
      }
      if (typeof body.llm_base_url === "string" && body.llm_base_url.trim()) {
        patch.llm_base_url = body.llm_base_url.trim().replace(/\/+$/, "");
      }
      if (body.clear_api_key === true) {
        patch.llm_api_key = "";
      } else if (typeof body.llm_api_key === "string" && body.llm_api_key.trim()) {
        patch.llm_api_key = body.llm_api_key.trim();
      }
      if (typeof body.llm_default_model === "string" && body.llm_default_model.trim()) {
        patch.llm_default_model = body.llm_default_model.trim();
      }
      if (typeof body.payment_link === "string" && /^https?:\/\//i.test(body.payment_link.trim())) {
        patch.payment_link = body.payment_link.trim();
      }
      if (body.credit_cost !== undefined) {
        const cost = Number(body.credit_cost);
        if (!Number.isFinite(cost) || cost < 0) {
          return sendJson(res, 400, { error: "credit_cost must be >= 0" });
        }
        patch.credit_cost = Math.floor(cost);
      }
      if (body.free_daily_credits !== undefined) {
        const v = Number(body.free_daily_credits);
        if (!Number.isFinite(v) || v < 0) {
          return sendJson(res, 400, { error: "free_daily_credits must be >= 0" });
        }
        patch.free_daily_credits = Math.floor(v);
        patch.starter_credits = Math.floor(v);
      }
      if (body.paid_daily_credits !== undefined) {
        const v = Number(body.paid_daily_credits);
        if (!Number.isFinite(v) || v < 0) {
          return sendJson(res, 400, { error: "paid_daily_credits must be >= 0" });
        }
        patch.paid_daily_credits = Math.floor(v);
      }
      if (body.free_daily_token_limit !== undefined) {
        const v = Number(body.free_daily_token_limit);
        if (!Number.isFinite(v) || v < 0) {
          return sendJson(res, 400, { error: "free_daily_token_limit must be >= 0" });
        }
        patch.free_daily_token_limit = Math.floor(v);
      }
      if (body.paid_daily_token_limit !== undefined) {
        const v = Number(body.paid_daily_token_limit);
        if (!Number.isFinite(v) || v < 0) {
          return sendJson(res, 400, { error: "paid_daily_token_limit must be >= 0" });
        }
        patch.paid_daily_token_limit = Math.floor(v);
      }
      for (const key of [
        "free_daily_quota",
        "free_starter_quota",
        "paid_daily_quota",
        "ultra_daily_quota",
        "pass_15_quota",
        "pass_30_quota",
        "ultra_30_quota",
      ]) {
        if (body[key] !== undefined) {
          const v = Number(body[key]);
          if (!Number.isFinite(v) || v < 0) {
            return sendJson(res, 400, { error: `${key} must be >= 0` });
          }
          patch[key] = Math.floor(v);
        }
      }
      if (body.ultra_30_coin_cost !== undefined) {
        const v = Math.floor(Number(body.ultra_30_coin_cost) || 0);
        if (v < 1) return sendJson(res, 400, { error: "ultra_30_coin_cost must be >= 1" });
        patch.ultra_30_coin_cost = v;
      }
      if (body.cogs_usd_per_million_units !== undefined) {
        const v = Number(body.cogs_usd_per_million_units);
        if (!Number.isFinite(v) || v < 0) {
          return sendJson(res, 400, { error: "cogs_usd_per_million_units must be >= 0" });
        }
        patch.cogs_usd_per_million_units = Math.round(v * 10000) / 10000;
      }
      if (body.myr_per_usd !== undefined) {
        const v = Number(body.myr_per_usd);
        if (!Number.isFinite(v) || v <= 0) {
          return sendJson(res, 400, { error: "myr_per_usd must be > 0" });
        }
        patch.myr_per_usd = Math.round(v * 10000) / 10000;
      }
      if (body.coin_quota_units !== undefined) {
        const v = Number(body.coin_quota_units);
        if (!Number.isFinite(v) || v < 1) {
          return sendJson(res, 400, { error: "coin_quota_units must be >= 1" });
        }
        patch.coin_quota_units = Math.floor(v);
      }
      if (body.default_token_multiplier !== undefined) {
        const v = Number(body.default_token_multiplier);
        if (!Number.isFinite(v) || v < 0) {
          return sendJson(res, 400, { error: "default_token_multiplier must be >= 0" });
        }
        patch.default_token_multiplier = Math.round(v * 100) / 100;
      }
      if (body.free_max_steps !== undefined) {
        const v = Number(body.free_max_steps);
        if (!Number.isFinite(v) || v < 1) {
          return sendJson(res, 400, { error: "free_max_steps must be >= 1" });
        }
        patch.free_max_steps = Math.floor(v);
      }
      if (body.paid_max_steps !== undefined) {
        const v = Number(body.paid_max_steps);
        if (!Number.isFinite(v) || v < 1) {
          return sendJson(res, 400, { error: "paid_max_steps must be >= 1" });
        }
        patch.paid_max_steps = Math.floor(v);
      }
      if (body.pass_duration_minutes !== undefined) {
        const v = Number(body.pass_duration_minutes);
        if (!Number.isFinite(v) || v < 1) {
          return sendJson(res, 400, { error: "pass_duration_minutes must be >= 1" });
        }
        patch.pass_duration_minutes = Math.floor(v);
      }
      const nonNegIntFields = [
        "free_rpm",
        "paid_rpm",
        "free_burst_10s",
        "paid_burst_10s",
        "free_tpm",
        "paid_tpm",
        "free_max_input_tokens",
        "paid_max_input_tokens",
        "ip_chat_rpm",
        "global_chat_rpm",
        "global_daily_token_limit",
      ];
      for (const field of nonNegIntFields) {
        if (body[field] !== undefined) {
          const v = Number(body[field]);
          if (!Number.isFinite(v) || v < 0) {
            return sendJson(res, 400, { error: `${field} must be >= 0` });
          }
          patch[field] = Math.floor(v);
        }
      }
      for (const field of ["free_max_concurrency", "paid_max_concurrency"]) {
        if (body[field] !== undefined) {
          const v = Number(body[field]);
          if (!Number.isFinite(v) || v < 1) {
            return sendJson(res, 400, { error: `${field} must be >= 1` });
          }
          patch[field] = Math.floor(v);
        }
      }
      for (const field of ["free_max_output_tokens", "paid_max_output_tokens"]) {
        if (body[field] !== undefined) {
          const v = Number(body[field]);
          if (!Number.isFinite(v) || v < 256) {
            return sendJson(res, 400, { error: `${field} must be >= 256` });
          }
          patch[field] = Math.floor(v);
        }
      }
      if (Array.isArray(body.models)) {
        const current = await fetchRow();
        const cleaned = normalizeModels(body.models, current?.models);
        if (cleaned.length === 0) {
          return sendJson(res, 400, { error: "At least one model is required." });
        }
        patch.models = cleaned;
      }

      const updated = await supabaseFetch("/rest/v1/app_settings?id=eq.1", {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(patch),
      });
      const row = Array.isArray(updated) && updated.length > 0 ? updated[0] : await fetchRow();
      return sendJson(res, 200, formatSettings(row, supabaseUrl));
    }

    return sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    return sendJson(res, err.status || 500, { error: err.message || "Internal server error" });
  }
}
