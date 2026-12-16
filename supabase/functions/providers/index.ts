// Supabase Edge Function: providers
// Endpoints (all require `Authorization: Bearer <supabase_access_token>`):
//   GET    /functions/v1/providers           -> list user's saved BYOK providers (keys masked)
//   POST   /functions/v1/providers           -> create a BYOK provider (encrypts API key via AES-256-GCM)
//   PATCH  /functions/v1/providers           -> update provider name, base_url, models, or rotate api_key
//   DELETE /functions/v1/providers?id=<uuid> -> delete a BYOK provider

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkSimpleRateLimit } from "../_shared/upstash.ts";
import { verifyAuthenticatedUser } from "../_shared/auth.ts";
import {
  encryptApiKey,
  FREE_API_PRESETS,
  maskApiKey,
  normalizeByokModels,
  PROVIDER_PRESETS,
  validateProviderBaseUrl,
} from "../_shared/byok.ts";

const MAX_PROVIDERS_PER_USER = 20;
const PROVIDER_SELECT =
  "id, name, preset, base_url, api_key_hint, models, is_free_api, free_api_enabled, free_api_priority, free_api_model, free_api_context_window, cooldown_until, last_error, created_at, updated_at";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
};

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function sanitizeProviderRow(row: Record<string, unknown>) {
  const models = Array.isArray(row.models) ? row.models : [];
  const firstModelId = models.length > 0 && models[0] && typeof models[0] === "object"
    ? String((models[0] as Record<string, unknown>).id ?? "")
    : "";
  const cooldownUntil = typeof row.cooldown_until === "string" ? row.cooldown_until : null;
  const cooldownRemainingSecs = cooldownUntil
    ? Math.max(0, Math.ceil((Date.parse(cooldownUntil) - Date.now()) / 1000))
    : 0;
  return {
    id: row.id,
    name: row.name,
    preset: row.preset,
    base_url: row.base_url,
    api_key_hint: row.api_key_hint,
    models,
    is_free_api: Boolean(row.is_free_api),
    free_api_enabled: row.free_api_enabled === undefined ? true : Boolean(row.free_api_enabled),
    free_api_priority:
      typeof row.free_api_priority === "number" && Number.isFinite(row.free_api_priority)
        ? Math.floor(row.free_api_priority)
        : 100,
    free_api_model:
      typeof row.free_api_model === "string" && row.free_api_model.trim()
        ? row.free_api_model.trim()
        : firstModelId || null,
    free_api_context_window:
      typeof row.free_api_context_window === "number" && Number.isFinite(row.free_api_context_window)
        ? Math.floor(row.free_api_context_window)
        : 32_768,
    cooldown_until: cooldownRemainingSecs > 0 ? cooldownUntil : null,
    cooldown_remaining_secs: cooldownRemainingSecs,
    last_error: cooldownRemainingSecs > 0 && typeof row.last_error === "string" ? row.last_error : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return jsonResponse({ ok: true }, 200);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const auth = await verifyAuthenticatedUser(admin, req);
  if (!auth.ok) {
    return jsonResponse({ error: auth.error, message: auth.message }, auth.status);
  }
  const userId = auth.userId;

  const rl = await checkSimpleRateLimit("providers", userId, 60, 60);
  if (!rl.allowed) {
    return jsonResponse(
      { error: "rate_limited", message: "Too many provider requests. Please wait a moment." },
      429,
      { "Retry-After": String(rl.resetSecs) },
    );
  }

  if (req.method === "GET") {
    const { data, error } = await admin
      .from("user_providers")
      .select(PROVIDER_SELECT)
      .eq("user_id", userId)
      .order("free_api_priority", { ascending: true })
      .order("created_at", { ascending: true });

    if (error) {
      return jsonResponse({ error: "db_error", message: error.message }, 500);
    }

    return jsonResponse({
      providers: (data ?? []).map((r) => sanitizeProviderRow(r as Record<string, unknown>)),
      presets: PROVIDER_PRESETS,
      free_api_presets: FREE_API_PRESETS,
    });
  }

  if (req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch (_) {
      return jsonResponse({ error: "invalid_request", message: "Expected JSON body" }, 400);
    }

    const { count, error: countErr } = await admin
      .from("user_providers")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId);
    if (countErr) {
      return jsonResponse({ error: "db_error", message: countErr.message }, 500);
    }
    if ((count ?? 0) >= MAX_PROVIDERS_PER_USER) {
      return jsonResponse(
        {
          error: "limit_reached",
          message: `You can save up to ${MAX_PROVIDERS_PER_USER} providers per account.`,
        },
        400,
      );
    }

    const presetRaw = typeof body.preset === "string" ? body.preset.trim().toLowerCase() : "custom";
    const preset = presetRaw in PROVIDER_PRESETS ? presetRaw : "custom";
    const name = (typeof body.name === "string" ? body.name.trim() : "").slice(0, 60) ||
      PROVIDER_PRESETS[preset].label;
    const rawBaseUrl =
      (typeof body.base_url === "string" && body.base_url.trim()) ||
      PROVIDER_PRESETS[preset].base_url;
    const urlCheck = validateProviderBaseUrl(rawBaseUrl);
    if (!urlCheck.ok) {
      return jsonResponse({ error: "invalid_base_url", message: urlCheck.error }, 400);
    }

    const rawApiKey = typeof body.api_key === "string" ? body.api_key.trim() : "";
    if (!rawApiKey) {
      return jsonResponse({ error: "invalid_api_key", message: "API key is required." }, 400);
    }
    if (rawApiKey.length > 512) {
      return jsonResponse({ error: "invalid_api_key", message: "API key is too long." }, 400);
    }

    const isFreeApi = Boolean(body.is_free_api);
    const freePreset = FREE_API_PRESETS.find((p) => p.id === preset);
    const freeApiModelRaw = typeof body.free_api_model === "string" ? body.free_api_model.trim().slice(0, 160) : "";
    const freeApiCtxRaw = Number(body.free_api_context_window);
    const freeApiContextWindow = Number.isFinite(freeApiCtxRaw) && freeApiCtxRaw >= 4096 && freeApiCtxRaw <= 10_000_000
      ? Math.floor(freeApiCtxRaw)
      : freePreset?.context_window ?? 32_768;

    let models = normalizeByokModels(body.models);
    if (models.length === 0 && isFreeApi) {
      const fallbackModel = freeApiModelRaw || freePreset?.default_model || "";
      if (fallbackModel) {
        models = [{ id: fallbackModel, context_window: freeApiContextWindow }];
      }
    }
    if (models.length === 0) {
      return jsonResponse(
        { error: "invalid_models", message: "Add at least one model ID for this provider." },
        400,
      );
    }

    const freeApiModel = freeApiModelRaw || models[0]?.id || null;
    const freeApiEnabled = body.free_api_enabled === undefined ? true : Boolean(body.free_api_enabled);
    const freeApiPriorityRaw = Number(body.free_api_priority);
    const freeApiPriority = Number.isFinite(freeApiPriorityRaw)
      ? Math.max(0, Math.min(1000, Math.floor(freeApiPriorityRaw)))
      : (isFreeApi ? (count ?? 0) + 1 : 100);

    let apiKeyEnc: string;
    try {
      apiKeyEnc = await encryptApiKey(rawApiKey);
    } catch (err) {
      return jsonResponse(
        { error: "encryption_unavailable", message: err instanceof Error ? err.message : String(err) },
        503,
      );
    }

    const { data, error } = await admin
      .from("user_providers")
      .insert({
        user_id: userId,
        name,
        preset,
        base_url: urlCheck.url,
        api_key_enc: apiKeyEnc,
        api_key_hint: maskApiKey(rawApiKey),
        models,
        is_free_api: isFreeApi,
        free_api_enabled: freeApiEnabled,
        free_api_priority: freeApiPriority,
        free_api_model: freeApiModel,
        free_api_context_window: freeApiContextWindow,
      })
      .select(PROVIDER_SELECT)
      .single();

    if (error) {
      return jsonResponse({ error: "db_error", message: error.message }, 500);
    }

    return jsonResponse({ provider: sanitizeProviderRow(data as Record<string, unknown>) }, 201);
  }

  if (req.method === "PATCH") {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch (_) {
      return jsonResponse({ error: "invalid_request", message: "Expected JSON body" }, 400);
    }

    // Batch priority reorder for Free API failover chain: { reorder_free_api: ["uuid1", "uuid2", ...] }
    if (Array.isArray(body.reorder_free_api)) {
      const ids = body.reorder_free_api
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim());
      if (ids.length === 0) {
        return jsonResponse({ error: "invalid_request", message: "reorder_free_api must contain provider IDs." }, 400);
      }
      const nowIso = new Date().toISOString();
      await Promise.all(
        ids.map((providerId, idx) =>
          admin
            .from("user_providers")
            .update({ free_api_priority: idx + 1, updated_at: nowIso })
            .eq("id", providerId)
            .eq("user_id", userId)
        ),
      );
      const { data, error } = await admin
        .from("user_providers")
        .select(PROVIDER_SELECT)
        .eq("user_id", userId)
        .order("free_api_priority", { ascending: true })
        .order("created_at", { ascending: true });
      if (error) {
        return jsonResponse({ error: "db_error", message: error.message }, 500);
      }
      return jsonResponse({
        ok: true,
        providers: (data ?? []).map((r) => sanitizeProviderRow(r as Record<string, unknown>)),
      }, 200);
    }

    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id) {
      return jsonResponse({ error: "invalid_request", message: "Provider id is required." }, 400);
    }

    const updates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if (typeof body.preset === "string") {
      const p = body.preset.trim().toLowerCase();
      updates.preset = p in PROVIDER_PRESETS ? p : "custom";
    }
    if (typeof body.name === "string" && body.name.trim()) {
      updates.name = body.name.trim().slice(0, 60);
    }
    if (typeof body.base_url === "string") {
      const urlCheck = validateProviderBaseUrl(body.base_url);
      if (!urlCheck.ok) {
        return jsonResponse({ error: "invalid_base_url", message: urlCheck.error }, 400);
      }
      updates.base_url = urlCheck.url;
    }
    if (Array.isArray(body.models)) {
      const models = normalizeByokModels(body.models);
      if (models.length === 0) {
        return jsonResponse(
          { error: "invalid_models", message: "Keep at least one model ID for this provider." },
          400,
        );
      }
      updates.models = models;
    }
    if (typeof body.is_free_api === "boolean") {
      updates.is_free_api = body.is_free_api;
    }
    if (typeof body.free_api_enabled === "boolean") {
      updates.free_api_enabled = body.free_api_enabled;
    }
    if (typeof body.free_api_priority === "number" && Number.isFinite(body.free_api_priority)) {
      updates.free_api_priority = Math.max(0, Math.min(1000, Math.floor(body.free_api_priority)));
    }
    if (typeof body.free_api_model === "string") {
      updates.free_api_model = body.free_api_model.trim().slice(0, 160) || null;
    }
    if (typeof body.free_api_context_window === "number" && Number.isFinite(body.free_api_context_window)) {
      const ctx = Math.floor(body.free_api_context_window);
      if (ctx >= 4096 && ctx <= 10_000_000) {
        updates.free_api_context_window = ctx;
      }
    }
    if (body.clear_cooldown === true) {
      updates.cooldown_until = null;
      updates.last_error = null;
    }
    if (typeof body.api_key === "string" && body.api_key.trim()) {
      const rawKey = body.api_key.trim();
      if (rawKey.length > 512) {
        return jsonResponse({ error: "invalid_api_key", message: "API key is too long." }, 400);
      }
      try {
        updates.api_key_enc = await encryptApiKey(rawKey);
        updates.api_key_hint = maskApiKey(rawKey);
        // Clear any previous auth/quota cooldown when the user rotates the key.
        updates.cooldown_until = null;
        updates.last_error = null;
      } catch (err) {
        return jsonResponse(
          { error: "encryption_unavailable", message: err instanceof Error ? err.message : String(err) },
          503,
        );
      }
    }

    const { data, error } = await admin
      .from("user_providers")
      .update(updates)
      .eq("id", id)
      .eq("user_id", userId)
      .select(PROVIDER_SELECT)
      .maybeSingle();

    if (error) {
      return jsonResponse({ error: "db_error", message: error.message }, 500);
    }
    if (!data) {
      return jsonResponse({ error: "not_found", message: "Provider not found." }, 404);
    }

    return jsonResponse({ provider: sanitizeProviderRow(data as Record<string, unknown>) }, 200);
  }

  if (req.method === "DELETE") {
    const url = new URL(req.url);
    const id = (url.searchParams.get("id") ?? "").trim();
    if (!id) {
      return jsonResponse({ error: "invalid_request", message: "Missing ?id=<provider_id>" }, 400);
    }

    const { error } = await admin
      .from("user_providers")
      .delete()
      .eq("id", id)
      .eq("user_id", userId);

    if (error) {
      return jsonResponse({ error: "db_error", message: error.message }, 500);
    }

    return jsonResponse({ ok: true, id }, 200);
  }

  return jsonResponse({ error: "method_not_allowed" }, 405);
});
