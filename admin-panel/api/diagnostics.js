// Admin Panel diagnostics: verifies that every external dependency the Openmi
// backend relies on is reachable and correctly configured.
//
// Endpoint:
//   GET  /api/diagnostics -> run every check against the deployed environment
//   POST /api/diagnostics -> same, but accepts temporary overrides so a value can
//                            be validated *before* it is saved to Vercel/Supabase:
//                            { llm_base_url, llm_api_key, resend_api_key,
//                              redis_url, redis_token, email_test_to }
//
// Secrets are never echoed back; only pass/fail, latency and a short reason.

import { readBody, requireAdminAuth, sendJson } from "./_supabase.js";

const DEFAULT_SUPABASE_URL = "https://umjlmqeghfrfpduhkits.supabase.co";
const REST_TIMEOUT_MS = 8000;
const EMAIL_TIMEOUT_MS = 12000;
const DEFAULT_LLM_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_RESEND_FROM = "Openmi Billing <billing@openmi.space>";
const STORAGE_BUCKET = "receipts";

// Order rows appear in within each group, independent of network completion order.
const CHECK_ORDER = [
  "env_vars",
  "supabase_rest",
  "supabase_auth",
  "database_tables",
  "storage_bucket",
  "edge_models",
  "edge_auth_guard",
  "redis",
  "resend",
  "resend_send",
  "llm_provider",
  "app_settings",
];

// Tables created by supabase/migrations — a missing one means the migrations
// were not (fully) applied to this project.
const EXPECTED_TABLES = [
  "app_settings",
  "user_credits",
  "credit_ledger",
  "device_codes",
  "payment_requests",
  "redeem_codes",
  "redeem_code_claims",
  "referrals",
  "user_referral_codes",
  "user_providers",
  "windows_waitlist",
];

function env(name) {
  return String(process.env[name] || "").trim();
}

function supabaseUrl() {
  return (env("SUPABASE_URL") || DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
}

function svcHeaders(serviceKey, extra = {}) {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    ...extra,
  };
}

// Reads a short, human-readable error body (PostgREST/Storage/HTTP).
async function errText(resp, limit = 220) {
  const text = await resp.text().catch(() => "");
  if (!text) return resp.statusText || `HTTP ${resp.status}`;
  try {
    const json = JSON.parse(text);
    const msg = json.message || json.msg || json.error_description || json.error || json.hint;
    if (typeof msg === "string" && msg.trim()) return msg.trim().slice(0, limit);
  } catch {
    // Not JSON — fall through to the raw text.
  }
  return text.trim().slice(0, limit);
}

function result(status, detail, hint = "", extra = {}) {
  return { status, detail, hint, ...extra };
}

async function pushCheck(checks, meta, fn) {
  const t0 = Date.now();
  try {
    const out = (await fn()) || result("pass", "OK");
    checks.push({
      id: meta.id,
      label: meta.label,
      group: meta.group,
      status: out.status || "pass",
      detail: String(out.detail ?? "OK").slice(0, 400),
      hint: String(out.hint || "").slice(0, 300),
      latency_ms: Date.now() - t0,
      ...(out.extra || {}),
    });
  } catch (err) {
    checks.push({
      id: meta.id,
      label: meta.label,
      group: meta.group,
      status: "fail",
      detail: String(err?.message || err || "Check failed").slice(0, 400),
      hint: String(err?.hint || "").slice(0, 300),
      latency_ms: Date.now() - t0,
    });
  }
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

async function checkSupabaseRest(url, serviceKey) {
  const resp = await fetch(`${url}/rest/v1/app_settings?id=eq.1&select=id,ai_enabled`, {
    headers: svcHeaders(serviceKey),
    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    return result("fail", await errText(resp), "Check SUPABASE_SERVICE_ROLE_KEY and that migration 3 (app_settings) is applied.");
  }
  const rows = await resp.json().catch(() => null);
  const hasRow = Array.isArray(rows) && rows.length > 0;
  return result(
    hasRow ? "pass" : "warn",
    hasRow ? "PostgREST reachable, app_settings row found" : "PostgREST reachable, but app_settings row id=1 is missing",
    hasRow ? "" : "Open the admin panel once (it seeds the row) or run migration 3.",
  );
}

async function checkSupabaseAuth(url, serviceKey) {
  const resp = await fetch(`${url}/auth/v1/admin/users?page=1&per_page=1`, {
    headers: svcHeaders(serviceKey),
    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
  });
  if (resp.status === 401 || resp.status === 403) {
    return result("fail", `Auth admin API rejected the key (HTTP ${resp.status})`, "The service role key is wrong/rotated, or it belongs to another project.");
  }
  if (!resp.ok) {
    return result("fail", await errText(resp), "Verify the Supabase project URL and service role key.");
  }
  const data = await resp.json().catch(() => ({}));
  const total = Array.isArray(data?.users) ? data.users.length : 0;
  return result("pass", `Auth admin API reachable (${total} user(s) on page 1)`);
}

async function checkDatabaseTables(url, serviceKey) {
  const results = await Promise.all(
    EXPECTED_TABLES.map(async (table) => {
      try {
        const resp = await fetch(`${url}/rest/v1/${table}?limit=1`, {
          headers: svcHeaders(serviceKey),
          signal: AbortSignal.timeout(REST_TIMEOUT_MS),
        });
        if (resp.ok) return { table, ok: true };
        return { table, ok: false, reason: await errText(resp, 120) };
      } catch (err) {
        return { table, ok: false, reason: err?.message || "network error" };
      }
    }),
  );
  const missing = results.filter((r) => !r.ok);
  if (missing.length === 0) {
    return result("pass", `All ${EXPECTED_TABLES.length} expected tables present`);
  }
  return result(
    missing.length === [...EXPECTED_TABLES].length ? "fail" : "warn",
    `Missing ${missing.length}/${EXPECTED_TABLES.length}: ${missing.map((m) => m.table).join(", ")}`,
    "Apply the pending files in supabase/migrations (supabase db push).",
  );
}

async function checkStorageBucket(url, serviceKey) {
  const resp = await fetch(`${url}/storage/v1/bucket/${STORAGE_BUCKET}`, {
    headers: svcHeaders(serviceKey),
    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
  });
  if (resp.ok) {
    const data = await resp.json().catch(() => ({}));
    const visibility = data?.public ? "public" : "private";
    return result("pass", `Bucket "${STORAGE_BUCKET}" found (${visibility})`);
  }
  if (resp.status === 404) {
    return result("fail", `Bucket "${STORAGE_BUCKET}" does not exist`, "Migration 4 creates it — payment receipts cannot upload without it.");
  }
  return result("fail", await errText(resp), "Storage API rejected the service role key.");
}

async function checkEdgeFunctionModels(url, apiKey) {
  const resp = await fetch(`${url}/functions/v1/models`, {
    headers: apiKey ? { apikey: apiKey } : {},
    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    return result(
      "fail",
      `HTTP ${resp.status}: ${await errText(resp, 160)}`,
      "Deploy with: supabase functions deploy models --no-verify-jwt",
    );
  }
  const data = await resp.json().catch(() => null);
  if (!Array.isArray(data)) {
    return result("fail", "Function responded, but not with a model array", "Check the models Edge Function logs.");
  }
  return result("pass", `models returned ${data.length} model(s)`);
}

async function checkEdgeFunctionAuthGuard(url, apiKey) {
  const resp = await fetch(`${url}/functions/v1/credits`, {
    headers: apiKey ? { apikey: apiKey } : {},
    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
  });
  if (resp.status === 401) {
    return result("pass", "credits is deployed and correctly rejects unauthenticated calls (HTTP 401)");
  }
  if (resp.status === 404) {
    return result("fail", "credits Edge Function not found (HTTP 404)", "Deploy with: supabase functions deploy credits --no-verify-jwt");
  }
  if (resp.ok) {
    return result("warn", `credits answered HTTP ${resp.status} without a token`, "Expected 401 — verify_jwt may be enabled/disabled incorrectly.");
  }
  return result("warn", `credits answered HTTP ${resp.status}`, "Unexpected status for an unauthenticated request — check the function logs.");
}

async function checkRedis(redisUrl, redisToken) {
  if (!redisUrl || !redisToken) {
    return result("skip", "Not configured", "Optional. Sets UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN for rate limits, concurrency caps and admin login lockout.");
  }
  if (!/^https:\/\//i.test(redisUrl)) {
    return result("fail", "Redis URL must start with https://", "Copy the REST URL from the Upstash console (not the redis:// TCP URL).");
  }
  const resp = await fetch(redisUrl.replace(/\/+$/, ""), {
    method: "POST",
    headers: { Authorization: `Bearer ${redisToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(["PING"]),
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    return result("fail", `HTTP ${resp.status}: ${await errText(resp, 140)}`, "Verify the Upstash REST token (it is not the database password).");
  }
  const data = await resp.json().catch(() => ({}));
  if (data?.error) {
    return result("fail", String(data.error), "Upstash rejected the command — regenerate the REST token.");
  }
  if (String(data?.result).toUpperCase() !== "PONG") {
    return result("warn", `Unexpected PING reply: ${JSON.stringify(data?.result)}`);
  }
  return result("pass", "PING → PONG (rate limiting active)");
}

async function checkResend(resendKey) {
  if (!resendKey) {
    return result("skip", "Not configured", "Optional. RESEND_API_KEY enables receipt/waitlist notification emails.");
  }
  const resp = await fetch("https://api.resend.com/domains", {
    headers: { Authorization: `Bearer ${resendKey}` },
    signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
  });
  if (resp.status === 401 || resp.status === 403) {
    return result("fail", `Resend rejected the key (HTTP ${resp.status})`, "Use a full-access Resend API key; restricted (sending-only) keys cannot list domains.");
  }
  if (!resp.ok) {
    return result("fail", `HTTP ${resp.status}: ${await errText(resp, 160)}`);
  }
  const data = await resp.json().catch(() => ({}));
  const domains = Array.isArray(data?.data) ? data.data : [];
  const verified = domains.filter((d) => String(d?.status).toLowerCase() === "verified");
  if (domains.length === 0) {
    return result("warn", "Key valid, but no sending domain is registered", "Add and verify a domain in Resend, or emails from RESEND_FROM will fail.");
  }
  return result("pass", `${domains.length} domain(s), ${verified.length} verified`);
}

async function sendResendTest(resendKey, to, from) {
  if (!resendKey) {
    return result("skip", "Resend not configured", "Set RESEND_API_KEY first.");
  }
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) {
    return result("fail", `Invalid test recipient: ${to || "(empty)"}`);
  }
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: from || DEFAULT_RESEND_FROM,
      to: [to],
      subject: "[Openmi] Diagnostics test email",
      text: [
        "This is a connectivity test from the Openmi admin panel.",
        "",
        `Sent at: ${new Date().toISOString()}`,
        "If you received this, Resend is configured correctly.",
      ].join("\n"),
    }),
    signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    return result("fail", `HTTP ${resp.status}: ${data?.message || data?.error || "send failed"}`, "A 403 usually means the from-domain is not verified in Resend.");
  }
  return result("pass", `Test email accepted by Resend (id ${String(data?.id || "").slice(0, 12)}…)`);
}

async function checkLlmProvider({ baseUrl, apiKey, defaultModel }) {
  if (!apiKey) {
    return result("fail", "No API key configured", "Save an LLM API key in Provider settings or set the LLM_API_KEY secret on the chat Edge Function.");
  }
  if (!/^https:\/\//i.test(baseUrl)) {
    return result("fail", "LLM base URL must be an https:// URL");
  }
  const root = baseUrl.replace(/\/+$/, "");
  const resp = await fetch(`${root}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    return result("fail", `HTTP ${resp.status}: ${await errText(resp, 160)}`, "Verify the key, the base URL path (/v1) and provider availability.");
  }
  const data = await resp.json().catch(() => null);
  const ids = Array.isArray(data?.data) ? data.data.map((m) => String(m?.id || "")) : [];
  if (ids.length === 0) {
    return result("warn", "Reachable, but returned no model list", "Some providers do not implement GET /models — chat may still work.");
  }
  if (defaultModel && !ids.includes(defaultModel)) {
    return result(
      "warn",
      `Reachable (${ids.length} models), but "${defaultModel}" is not in the list`,
      "Pick a model ID from the provider list or chat requests will fail.",
    );
  }
  return result("pass", `Reachable — ${ids.length} model(s)${defaultModel ? `, "${defaultModel}" available` : ""}`);
}

function checkEnvPresence() {
  const required = [];
  if (!env("ADMIN_PASSPHRASE")) required.push("ADMIN_PASSPHRASE");
  if (!env("SUPABASE_SERVICE_ROLE_KEY")) required.push("SUPABASE_SERVICE_ROLE_KEY");
  const optionalMissing = [];
  if (!env("SUPABASE_URL")) optionalMissing.push("SUPABASE_URL (using built-in default)");
  if (!env("UPSTASH_REDIS_REST_URL") && !env("UPSTASH_REDIS_REST_TOKEN")) {
    optionalMissing.push("UPSTASH_REDIS_REST_URL/TOKEN");
  }
  if (!env("RESEND_API_KEY")) optionalMissing.push("RESEND_API_KEY");
  if (!env("RECEIPT_NOTIFY_EMAIL")) optionalMissing.push("RECEIPT_NOTIFY_EMAIL");

  if (required.length > 0) {
    return result("fail", `Missing required: ${required.join(", ")}`, "Set them in Vercel → Project → Settings → Environment Variables, then redeploy.");
  }
  if (optionalMissing.length > 0) {
    return result("warn", `Required set · optional missing: ${optionalMissing.join(", ")}`, "Optional variables only disable specific features.");
  }
  return result("pass", "All admin-panel environment variables present");
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export default async function handler(req, res) {
  try {
    if (!requireAdminAuth(req, res)) return;

    if (req.method !== "GET" && req.method !== "POST") {
      return sendJson(res, 405, { error: "Method not allowed" });
    }

    const body = req.method === "POST" ? await readBody(req) : {};

    const url = supabaseUrl();
    const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
    const anonKey = env("SUPABASE_ANON_KEY") || env("SUPABASE_PUBLISHABLE_KEY") || serviceKey;

    const checks = [];

    // Config sanity first — everything else depends on it.
    checks.push({
      id: "env_vars",
      label: "Admin panel environment variables",
      group: "config",
      latency_ms: 0,
      ...checkEnvPresence(),
    });

    if (!serviceKey) {
      return sendJson(res, 200, {
        ok: false,
        checked_at: new Date().toISOString(),
        supabase_url: url,
        summary: summarize(checks),
        checks,
        note: "SUPABASE_SERVICE_ROLE_KEY is missing, so database-backed checks were skipped.",
      });
    }

    // Load current app settings once (used by the LLM + catalog checks).
    let settingsRow = null;
    let settingsError = null;
    try {
      const resp = await fetch(`${url}/rest/v1/app_settings?id=eq.1&select=*`, {
        headers: svcHeaders(serviceKey),
        signal: AbortSignal.timeout(REST_TIMEOUT_MS),
      });
      if (resp.ok) {
        const rows = await resp.json().catch(() => []);
        settingsRow = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      } else {
        settingsError = await errText(resp);
      }
    } catch (err) {
      settingsError = err?.message || "network error";
    }

    const overrideBaseUrl =
      typeof body.llm_base_url === "string" && body.llm_base_url.trim()
        ? body.llm_base_url.trim().replace(/\/+$/, "")
        : "";
    const savedBaseUrl = String(settingsRow?.llm_base_url || DEFAULT_LLM_BASE_URL).replace(/\/+$/, "");
    const overrideLlmKey = typeof body.llm_api_key === "string" ? body.llm_api_key.trim() : "";
    // Never send the stored key to a different (unsaved) host.
    const canReuseStoredKey = !overrideBaseUrl || overrideBaseUrl === savedBaseUrl;
    const llmKey = overrideLlmKey || (canReuseStoredKey ? String(settingsRow?.llm_api_key || "").trim() : "");
    const llmBaseUrl = overrideBaseUrl || savedBaseUrl;
    const llmModel = String(settingsRow?.llm_default_model || "").trim();

    const redisUrl = typeof body.redis_url === "string" && body.redis_url.trim() ? body.redis_url.trim() : env("UPSTASH_REDIS_REST_URL");
    const redisToken = typeof body.redis_token === "string" && body.redis_token.trim() ? body.redis_token.trim() : env("UPSTASH_REDIS_REST_TOKEN");
    const resendKey = typeof body.resend_api_key === "string" && body.resend_api_key.trim() ? body.resend_api_key.trim() : env("RESEND_API_KEY");
    const emailTestTo = typeof body.email_test_to === "string" ? body.email_test_to.trim() : "";

    await Promise.all([
      pushCheck(checks, { id: "supabase_rest", label: "Supabase REST (PostgREST)", group: "database" }, () =>
        checkSupabaseRest(url, serviceKey),
      ),
      pushCheck(checks, { id: "supabase_auth", label: "Supabase Auth admin API", group: "database" }, () =>
        checkSupabaseAuth(url, serviceKey),
      ),
      pushCheck(checks, { id: "database_tables", label: "Database schema / migrations", group: "database" }, () =>
        checkDatabaseTables(url, serviceKey),
      ),
      pushCheck(checks, { id: "storage_bucket", label: "Storage bucket (receipts)", group: "storage" }, () =>
        checkStorageBucket(url, serviceKey),
      ),
      pushCheck(checks, { id: "edge_models", label: "Edge Function: models", group: "functions" }, () =>
        checkEdgeFunctionModels(url, anonKey),
      ),
      pushCheck(checks, { id: "edge_auth_guard", label: "Edge Function: credits (auth guard)", group: "functions" }, () =>
        checkEdgeFunctionAuthGuard(url, anonKey),
      ),
      pushCheck(checks, { id: "redis", label: "Upstash Redis (rate limits)", group: "cache" }, () =>
        checkRedis(redisUrl, redisToken),
      ),
      pushCheck(checks, { id: "resend", label: "Resend (transactional email)", group: "email" }, () =>
        checkResend(resendKey),
      ),
      emailTestTo
        ? pushCheck(checks, { id: "resend_send", label: `Resend test email → ${emailTestTo}`, group: "email" }, () =>
            sendResendTest(resendKey, emailTestTo, env("RECEIPT_FROM_EMAIL") || DEFAULT_RESEND_FROM),
          )
        : Promise.resolve(),
      pushCheck(checks, { id: "llm_provider", label: "AI provider (LLM)", group: "ai" }, () =>
        checkLlmProvider({
          baseUrl: llmBaseUrl,
          apiKey: llmKey,
          defaultModel: llmModel,
        }),
      ),
      pushCheck(checks, { id: "app_settings", label: "Live chat configuration", group: "ai" }, () => {
        if (settingsError) {
          return result("fail", `Could not read app_settings: ${settingsError}`, "Apply migration 3 (app_settings).");
        }
        if (!settingsRow) {
          return result("fail", "app_settings row id=1 not found", "Open the admin panel to seed defaults.");
        }
        const models = Array.isArray(settingsRow.models) ? settingsRow.models : [];
        const problems = [];
        if (settingsRow.ai_enabled === false) problems.push("AI is globally PAUSED");
        if (models.length === 0) problems.push("model catalog is empty");
        if (!String(settingsRow.llm_default_model || "").trim()) problems.push("llm_default_model is empty");
        if (problems.length > 0) {
          return result("warn", problems.join(" · "), "Fix these in Provider, Billing & Checkout.");
        }
        return result("pass", `${models.length} model(s) configured, AI online, default "${settingsRow.llm_default_model}"`);
      }),
    ]);

    // Checks are collected concurrently, so impose a deterministic display order:
    // config → database → storage → functions → cache → email → ai.
    const groupOrder = ["config", "database", "storage", "functions", "cache", "email", "ai"];
    checks.sort(
      (a, b) =>
        groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group) ||
        CHECK_ORDER.indexOf(a.id) - CHECK_ORDER.indexOf(b.id),
    );

    const summary = summarize(checks);
    return sendJson(res, 200, {
      ok: summary.fail === 0,
      checked_at: new Date().toISOString(),
      supabase_url: url,
      summary,
      checks,
    });
  } catch (err) {
    return sendJson(res, err.status || 500, { error: err.message || "Diagnostics failed" });
  }
}

function summarize(checks) {
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0, total: checks.length };
  for (const c of checks) {
    if (summary[c.status] === undefined) summary.pass += 1;
    else summary[c.status] += 1;
  }
  return summary;
}
