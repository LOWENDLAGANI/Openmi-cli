// Supabase Edge Function: models
// Endpoint:
//   GET /functions/v1/models -> ModelInfo[] ({ id, label, context_window, token_multiplier, credit_cost, paid_only })
//
// Reads live catalog from `public.app_settings.models` (if present), falling back to
// `OPENMI_MODELS_JSON` secret or the built-in default catalog.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkSimpleRateLimit, getClientIp } from "../_shared/upstash.ts";
import {
  formatByokModelId,
  FREE_API_AUTO_MODEL_ID,
  normalizeByokModels,
} from "../_shared/byok.ts";

interface FreePoolModel {
  id: string;
  label?: string;
  active?: boolean;
  note?: string;
}

interface ModelInfo {
  id: string;
  label: string;
  context_window: number;
  token_multiplier: number;
  credit_cost: number;
  paid_only: boolean;
  ultra_only: boolean;
  free_unlimited?: boolean;
  supports_vision?: boolean;
  requires_data_consent?: boolean;
  data_consent_accepted?: boolean;
  display_name?: string;
  description?: string;
  free_pool_models?: FreePoolModel[];
  free_pool_availability_pct?: number;
  is_byok?: boolean;
  provider_name?: string;
}

const MAX_FREE_POOL_MODELS = 20;

function normalizeFreePoolModels(value: unknown): FreePoolModel[] {
  if (!Array.isArray(value)) return [];
  const out: FreePoolModel[] = [];
  for (const raw of value) {
    if (out.length >= MAX_FREE_POOL_MODELS) break;
    if (typeof raw === "string") {
      const id = raw.trim().slice(0, 160);
      if (id) out.push({ id });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim().slice(0, 160) : "";
    if (!id) continue;
    const label = typeof item.label === "string" ? item.label.trim().slice(0, 100) : "";
    const note = typeof item.note === "string" ? item.note.trim().slice(0, 80) : "";
    const active = item.active === true;
    out.push({
      id,
      ...(label ? { label } : {}),
      ...(active ? { active: true } : {}),
      ...(note ? { note } : {}),
    });
  }
  return out;
}

const DEFAULT_MODELS: ModelInfo[] = [
  { id: "openmi-default", label: "Openmi Default", context_window: 128000, token_multiplier: 1.0, credit_cost: 3, paid_only: false, ultra_only: false, supports_vision: true },
  { id: "openai/gpt-4o-mini", label: "GPT-4o Mini", context_window: 128000, token_multiplier: 1.0, credit_cost: 2, paid_only: false, ultra_only: false, supports_vision: true },
  { id: "openai/gpt-4o", label: "GPT-4o", context_window: 128000, token_multiplier: 8.0, credit_cost: 3, paid_only: true, ultra_only: false, supports_vision: true },
  { id: "anthropic/claude-3.5-sonnet", label: "Claude 3.5 Sonnet", context_window: 200000, token_multiplier: 10.0, credit_cost: 3, paid_only: true, ultra_only: false, supports_vision: true },
];

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=15",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      ...(extraHeaders ?? {}),
    },
  });
}

function normalizeModelList(value: unknown): ModelInfo[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: ModelInfo[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    const id = typeof m.id === "string" ? m.id.trim() : "";
    if (!id) continue;
    const label = typeof m.label === "string" && m.label.trim() ? m.label.trim() : id;
    const contextWindow =
      typeof m.context_window === "number" && Number.isFinite(m.context_window)
        ? Math.max(1000, Math.floor(m.context_window))
        : 128000;
    const creditCost =
      typeof m.credit_cost === "number" && Number.isFinite(m.credit_cost) && m.credit_cost >= 0
        ? Math.floor(m.credit_cost)
        : 3;
    const freeUnlimited = Boolean(m.free_unlimited);
    const tokenMultiplier = freeUnlimited
      ? 0
      : typeof m.token_multiplier === "number" && Number.isFinite(m.token_multiplier) && m.token_multiplier >= 0
        ? m.token_multiplier
        : 1.0;
    const ultraOnly = Boolean(m.ultra_only);
    const paidOnly = ultraOnly || Boolean(m.paid_only);
    const supportsVision = typeof m.supports_vision === "boolean" ? m.supports_vision : undefined;
    const requiresDataConsent = Boolean(m.requires_data_consent);
    // NOTE: only public fields are copied. `api_key`, `base_url`, and `secret_daily_*`
    // are intentionally dropped because this endpoint is readable by every client.
    const displayName = typeof m.display_name === "string" ? m.display_name.trim() : "";
    const description = typeof m.description === "string" ? m.description.trim() : "";
    const freePoolModels = normalizeFreePoolModels(m.free_pool_models);
    out.push({
      id,
      label,
      context_window: contextWindow,
      token_multiplier: tokenMultiplier,
      credit_cost: freeUnlimited ? 0 : creditCost,
      paid_only: paidOnly,
      ultra_only: ultraOnly,
      ...(freeUnlimited ? { free_unlimited: true } : {}),
      ...(supportsVision !== undefined ? { supports_vision: supportsVision } : {}),
      ...(requiresDataConsent ? { requires_data_consent: true } : {}),
      ...(displayName ? { display_name: displayName } : {}),
      ...(description ? { description } : {}),
      ...(freePoolModels.length > 0 ? { free_pool_models: freePoolModels } : {}),
    });
  }
  return out.length > 0 ? out : null;
}

function loadEnvModels(): ModelInfo[] {
  const raw = Deno.env.get("OPENMI_MODELS_JSON");
  if (!raw) return DEFAULT_MODELS;
  try {
    const parsed = JSON.parse(raw);
    const normalized = normalizeModelList(parsed);
    if (normalized) return normalized;
  } catch (_) {
    // Ignore malformed OPENMI_MODELS_JSON.
  }
  return DEFAULT_MODELS;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return jsonResponse({ ok: true }, 200);
  }
  if (req.method !== "GET" && req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  const clientIp = getClientIp(req);
  if (clientIp !== "unknown") {
    const rl = await checkSimpleRateLimit("models", clientIp, 60, 60);
    if (!rl.allowed) {
      return jsonResponse(
        { error: "rate_limited", message: "Too many model catalog requests. Please wait a moment." },
        429,
        { "Retry-After": String(rl.resetSecs) },
      );
    }
  }

  if (req.method === "POST") {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse({ error: "server_not_configured" }, 500);
    }
    const authHeader = req.headers.get("Authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!bearer) {
      return jsonResponse({ error: "unauthorized", message: "Sign in required." }, 401);
    }
    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userErr } = await admin.auth.getUser(bearer);
    const userId = userData?.user?.id;
    if (userErr || !userId) {
      return jsonResponse({ error: "unauthorized", message: "Invalid or expired session." }, 401);
    }
    let body: Record<string, unknown> = {};
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch (_) {
      return jsonResponse({ error: "invalid_json", message: "Expected JSON body." }, 400);
    }
    const modelId = typeof body.model_id === "string" ? body.model_id.trim() : "";
    if (!modelId || modelId.length > 200) {
      return jsonResponse({ error: "invalid_model_id", message: "A valid model_id is required." }, 400);
    }
    const acceptedAt = new Date().toISOString();
    const { error: upsertErr } = await admin
      .from("user_model_consents")
      .upsert(
        { user_id: userId, model_id: modelId, accepted_at: acceptedAt },
        { onConflict: "user_id,model_id" },
      );
    if (upsertErr) {
      return jsonResponse(
        { error: "consent_save_failed", message: upsertErr.message },
        500,
        { "Cache-Control": "private, no-store" },
      );
    }
    return jsonResponse(
      { ok: true, model_id: modelId, data_consent_accepted: true, accepted_at: acceptedAt },
      200,
      { "Cache-Control": "private, no-store" },
    );
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  let catalog: ModelInfo[] = loadEnvModels();
  let hasUserByok = false;

  if (supabaseUrl && serviceRoleKey) {
    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    try {
      let { data, error } = await admin
        .from("app_settings")
        .select("models, free_pool_total_tokens, free_pool_remaining_tokens")
        .eq("id", 1)
        .maybeSingle();
      if (error) {
        // Fallback if free_pool_* columns are not migrated yet.
        const fallback = await admin
          .from("app_settings")
          .select("models")
          .eq("id", 1)
          .maybeSingle();
        data = fallback.data as typeof data;
      }
      const normalized = normalizeModelList(data?.models);
      if (normalized) {
        catalog = normalized;
      }
      const rawTotal = (data as Record<string, unknown> | null)?.free_pool_total_tokens;
      const rawRemaining = (data as Record<string, unknown> | null)?.free_pool_remaining_tokens;
      if (rawTotal !== undefined && rawTotal !== null && rawRemaining !== undefined && rawRemaining !== null) {
        const total = Number(rawTotal);
        const remaining = Number(rawRemaining);
        if (Number.isFinite(total) && Number.isFinite(remaining)) {
          const freePoolPct =
            total <= 0 || remaining <= 0
              ? 0
              : Math.max(0, Math.min(100, Math.round((remaining / total) * 100)));
          catalog = catalog.map((m) => {
            const label = `${m.display_name || ""} ${m.label || ""}`.toLowerCase();
            if (m.free_unlimited === true || label.includes("openmi free")) {
              return { ...m, free_pool_availability_pct: freePoolPct };
            }
            return m;
          });
        }
      }
    } catch (_) {
      // Fall back to env/default if app_settings is not migrated yet.
    }

    // If the caller supplied a valid user JWT, append their personal BYOK models.
    const authHeader = req.headers.get("Authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (bearer) {
      try {
        const { data: userData } = await admin.auth.getUser(bearer);
        const userId = userData?.user?.id;
        if (userId) {
          hasUserByok = true;
          try {
            const { data: consentRows } = await admin
              .from("user_model_consents")
              .select("model_id")
              .eq("user_id", userId);
            if (Array.isArray(consentRows) && consentRows.length > 0) {
              const acceptedSet = new Set(
                consentRows
                  .map((r) => (typeof r.model_id === "string" ? r.model_id.trim() : ""))
                  .filter(Boolean),
              );
              catalog = catalog.map((m) =>
                acceptedSet.has(m.id) ? { ...m, data_consent_accepted: true } : m,
              );
            }
          } catch (_) {
            // Ignore if user_model_consents table is not migrated yet.
          }

          const { data: providers } = await admin
            .from("user_providers")
            .select("id, name, models, is_free_api, free_api_enabled, free_api_priority, free_api_context_window")
            .eq("user_id", userId)
            .order("free_api_priority", { ascending: true })
            .order("created_at", { ascending: true });

          if (Array.isArray(providers)) {
            const byokModels: ModelInfo[] = [];

            const freeApiChain = providers.filter(
              (p) => Boolean(p.is_free_api) && (p.free_api_enabled === undefined || Boolean(p.free_api_enabled)),
            );
            if (freeApiChain.length > 0) {
              const chainNames = freeApiChain
                .map((p) => (typeof p.name === "string" && p.name.trim() ? p.name.trim() : "Provider"))
                .slice(0, 4);
              const chainLabel = chainNames.join(" → ") + (freeApiChain.length > 4 ? ` +${freeApiChain.length - 4}` : "");
              const maxCtx = freeApiChain.reduce((acc, p) => {
                const c = typeof p.free_api_context_window === "number" && Number.isFinite(p.free_api_context_window)
                  ? Math.floor(p.free_api_context_window)
                  : 32_768;
                return Math.max(acc, c);
              }, 32_768);
              byokModels.push({
                id: FREE_API_AUTO_MODEL_ID,
                label: "Free API (Auto)",
                display_name: "Free API (Auto)",
                description: `Auto-failover · ${chainLabel}`,
                context_window: maxCtx,
                token_multiplier: 0,
                credit_cost: 0,
                paid_only: false,
                ultra_only: false,
                is_byok: true,
                provider_name: "Free API",
              });
            }

            for (const p of providers) {
              const providerId = typeof p.id === "string" ? p.id : "";
              const providerName = typeof p.name === "string" && p.name.trim() ? p.name.trim() : "BYOK";
              if (!providerId) continue;
              const entries = normalizeByokModels(p.models);
              for (const m of entries) {
                const label = m.display_name || m.id;
                byokModels.push({
                  id: formatByokModelId(providerId, m.id),
                  label,
                  display_name: label,
                  description: `BYOK · ${providerName} (${m.id})`,
                  context_window: m.context_window ?? 128000,
                  token_multiplier: 0,
                  credit_cost: 0,
                  paid_only: false,
                  ultra_only: false,
                  is_byok: true,
                  provider_name: providerName,
                });
              }
            }
            if (byokModels.length > 0) {
              catalog = [...catalog, ...byokModels];
            }
          }
        }
      } catch (_) {
        // Ignore if user_providers table is not migrated yet or token is invalid.
      }
    }
  }

  return jsonResponse(
    catalog,
    200,
    hasUserByok ? { "Cache-Control": "private, no-store" } : undefined,
  );
});
