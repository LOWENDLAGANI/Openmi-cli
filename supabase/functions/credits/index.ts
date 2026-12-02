// Supabase Edge Function: credits
// Endpoint:
//   GET /functions/v1/credits -> CreditStatus
//
// Requires `Authorization: Bearer <supabase_access_token>`.
// Settles 00:00 UTC daily allowance via `sync_user_daily_credits` and returns
// daily balance, wallet credit, paid_until window, active hourly pass, and checkout link.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkSimpleRateLimit } from "../_shared/upstash.ts";

const DEFAULT_PAYMENT_LINK = "https://sociabuzz.com/minetallestmc/tribe";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      ...(extraHeaders ?? {}),
    },
  });
}

function safeHttpUrl(raw: unknown, fallback: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (/^https?:\/\//i.test(s)) return s;
  return fallback;
}

const DEFAULT_WEB_BASE_URL = "https://www.openmi.space";

function derivePayUrl(): string {
  const explicit = safeHttpUrl(Deno.env.get("OPENMI_PAY_URL"), "");
  if (explicit) return explicit;
  const verifyUrl = safeHttpUrl(Deno.env.get("OPENMI_CLI_VERIFY_URL"), "");
  if (verifyUrl) {
    try {
      return new URL("/pay", verifyUrl).toString();
    } catch (_) {
      // ignore invalid URL
    }
  }
  return `${DEFAULT_WEB_BASE_URL}/pay`;
}

function deriveProviderUrl(): string {
  const explicit = safeHttpUrl(Deno.env.get("OPENMI_PROVIDER_URL"), "");
  if (explicit) return explicit;
  const verifyUrl = safeHttpUrl(Deno.env.get("OPENMI_CLI_VERIFY_URL"), "");
  if (verifyUrl) {
    try {
      return new URL("/provider", verifyUrl).toString();
    } catch (_) {
      // ignore invalid URL
    }
  }
  const payUrl = safeHttpUrl(Deno.env.get("OPENMI_PAY_URL"), "");
  if (payUrl) {
    try {
      return new URL("/provider", payUrl).toString();
    } catch (_) {
      // ignore invalid URL
    }
  }
  return `${DEFAULT_WEB_BASE_URL}/provider`;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return jsonResponse({ ok: true }, 200);
  }
  if (req.method !== "GET" && req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!bearer) {
    return jsonResponse({ error: "unauthorized", message: "Missing bearer token" }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: userData, error: userErr } = await admin.auth.getUser(bearer);
  if (userErr || !userData?.user) {
    return jsonResponse({ error: "unauthorized", message: "Invalid or expired token" }, 401);
  }

  const userId = userData.user.id;
  // Enforce email verification for new email/password signups before initializing free-tier quota.
  const EMAIL_VERIFY_CUTOFF_MS = Date.parse("2026-12-02T00:00:00Z");
  const createdAtMs = userData.user.created_at ? Date.parse(userData.user.created_at) : 0;
  const authProvider = String(userData.user.app_metadata?.provider ?? "email");
  if (
    authProvider === "email" &&
    Number.isFinite(createdAtMs) &&
    createdAtMs >= EMAIL_VERIFY_CUTOFF_MS &&
    !userData.user.email_confirmed_at
  ) {
    return jsonResponse(
      {
        error: "email_not_verified",
        message: "Please confirm your email address to activate your Openmi account.",
      },
      403,
    );
  }

  if (req.method === "POST") {
    const rlPost = await checkSimpleRateLimit("credits-convert", userId, 10, 60);
    if (!rlPost.allowed) {
      return jsonResponse(
        { error: "rate_limited", message: "Too many conversion attempts. Please wait a moment." },
        429,
        { "Retry-After": String(rlPost.resetSecs) },
      );
    }

    let body: Record<string, unknown> = {};
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch (_) {
      return jsonResponse({ error: "invalid_json", message: "Invalid JSON body." }, 400);
    }

    // `action: "convert_quota"` buys non-expiring PAYG units with wallet Coins.
    if (body.action === "convert_quota") {
      const coins = Math.floor(Number(body.coins ?? 0));
      if (!Number.isFinite(coins) || coins <= 0) {
        return jsonResponse({ error: "invalid_amount", message: "Enter a positive number of Coins." }, 400);
      }
      const { data: convertedQuota, error: quotaErr } = await admin.rpc("convert_coin_to_quota", {
        p_user_id: userId,
        p_coins: coins,
      });
      if (quotaErr) {
        const msg = quotaErr.message || "Could not convert Coins to quota.";
        const isInsufficient = /not enough/i.test(msg);
        return jsonResponse(
          { error: isInsufficient ? "insufficient_coins" : "convert_failed", message: msg },
          400,
        );
      }
      return jsonResponse(convertedQuota ?? { ok: true }, 200);
    }

    const planId = typeof body.plan_id === "string" ? body.plan_id.trim() : "";
    if (planId !== "pass-15" && planId !== "pass-30" && planId !== "ultra-30") {
      return jsonResponse({ error: "invalid_plan", message: "Choose pass-15, pass-30, or ultra-30." }, 400);
    }

    const { data: converted, error: convertErr } = await admin.rpc("convert_wallet_coins_to_pass", {
      p_user_id: userId,
      p_plan_id: planId,
    });
    if (convertErr) {
      const msg = convertErr.message || "Could not convert coins to pass.";
      const isInsufficient = /not enough/i.test(msg);
      return jsonResponse({ error: isInsufficient ? "insufficient_coins" : "convert_failed", message: msg }, 400);
    }
    return jsonResponse(converted ?? { ok: true }, 200);
  }

  const rl = await checkSimpleRateLimit("credits", userId, 60, 60);
  if (!rl.allowed) {
    return jsonResponse(
      { error: "rate_limited", message: "Too many credit status requests. Please wait a moment." },
      429,
      { "Retry-After": String(rl.resetSecs) },
    );
  }
  const envPayUrl = derivePayUrl();
  const envProviderUrl = deriveProviderUrl();

  // Preferred path: atomic starter-grant + active pass sync RPC, plus live service status.
  const [{ data: synced, error: rpcErr }, { data: settingsRow }] = await Promise.all([
    admin.rpc("sync_user_daily_credits", { p_user_id: userId }),
    admin
      .from("app_settings")
      .select("ai_enabled, pass_15_coin_cost, pass_30_coin_cost, ultra_30_coin_cost, coin_quota_units, pass_15_quota, pass_30_quota, ultra_30_quota, free_starter_quota")
      .eq("id", 1)
      .maybeSingle(),
  ]);

  const aiEnabled = settingsRow ? settingsRow.ai_enabled !== false : true;
  const pass15CoinCost =
    settingsRow && typeof settingsRow.pass_15_coin_cost === "number" && settingsRow.pass_15_coin_cost > 0
      ? Math.floor(settingsRow.pass_15_coin_cost)
      : 15;
  const pass30CoinCost =
    settingsRow && typeof settingsRow.pass_30_coin_cost === "number" && settingsRow.pass_30_coin_cost > 0
      ? Math.floor(settingsRow.pass_30_coin_cost)
      : 29;
  const ultra30CoinCost =
    settingsRow && typeof settingsRow.ultra_30_coin_cost === "number" && settingsRow.ultra_30_coin_cost > 0
      ? Math.floor(settingsRow.ultra_30_coin_cost)
      : 89;
  const coinQuotaUnits =
    settingsRow && typeof settingsRow.coin_quota_units === "number" && settingsRow.coin_quota_units > 0
      ? Math.floor(settingsRow.coin_quota_units)
      : 250_000;
  const freeStarterQuota =
    settingsRow && typeof settingsRow.free_starter_quota === "number" && settingsRow.free_starter_quota >= 0
      ? Math.floor(settingsRow.free_starter_quota)
      : 1_000_000;

  if (!rpcErr && synced && typeof synced === "object") {
    const s = synced as Record<string, unknown>;
    const isUltra = Boolean(s.is_ultra);
    const isPaid = Boolean(s.is_paid);
    const paymentLink = safeHttpUrl(s.payment_link, DEFAULT_PAYMENT_LINK);
    return jsonResponse({
      plan: String(s.plan ?? "free"),
      is_ultra: isUltra,
      is_paid: isPaid,
      has_paid: Boolean(s.has_paid),
      ultra_until: s.ultra_until ?? null,
      paid_until: s.paid_until ?? null,
      balance: Number(s.balance ?? 0),
      wallet_credit: Number(s.wallet_credit ?? 0),
      daily_limit: Number(s.daily_limit ?? (isUltra ? 150 : isPaid ? 15 : 6)),
      daily_tokens_used: Number(s.daily_tokens_used ?? 0),
      daily_token_limit: Number(s.daily_token_limit ?? (isUltra ? 15_000_000 : isPaid ? 5_000_000 : 0)),
      daily_quota_used: Number(s.daily_quota_used ?? 0),
      daily_quota_limit: Number(s.daily_quota_limit ?? (isUltra ? 15_000_000 : isPaid ? 5_000_000 : 0)),
      free_daily_quota_used: 0,
      free_daily_quota_limit: 0,
      free_starter_quota: Number(s.free_starter_quota ?? freeStarterQuota),
      starter_quota_granted: Boolean(s.starter_quota_granted ?? true),
      pass_quota_remaining: Number(s.pass_quota_remaining ?? 0),
      pass_quota_total: Number(s.pass_quota_total ?? 0),
      quota_wallet: Number(s.quota_wallet ?? 0),
      debt_units: Number(s.debt_units ?? 0),
      payg_mode: Boolean(s.payg_mode),
      coin_quota_units: coinQuotaUnits,
      pass_15_quota: Number(s.pass_15_quota ?? settingsRow?.pass_15_quota ?? 2_500_000),
      pass_30_quota: Number(s.pass_30_quota ?? settingsRow?.pass_30_quota ?? 5_000_000),
      ultra_30_quota: Number(s.ultra_30_quota ?? settingsRow?.ultra_30_quota ?? 15_000_000),
      total_tokens_used: Number(s.total_tokens_used ?? 0),
      max_steps: Number(s.max_steps ?? (isUltra ? 700 : isPaid ? 70 : 40)),
      pass_15_coin_cost: pass15CoinCost,
      pass_30_coin_cost: pass30CoinCost,
      ultra_30_coin_cost: ultra30CoinCost,
      ai_enabled: aiEnabled,
      next_reset_at: s.next_reset_at ?? null,
      payment_link: paymentLink,
      pay_url: envPayUrl || paymentLink,
      provider_url: envProviderUrl || null,
      topup_paused: Boolean(s.topup_paused),
    });
  }

  // Fallback for pre-migration databases.
  const { data: existing, error: selectErr } = await admin
    .from("user_credits")
    .select("balance, plan")
    .eq("user_id", userId)
    .maybeSingle();

  if (selectErr) {
    return jsonResponse({ error: "db_error", message: selectErr.message }, 500);
  }

  if (existing) {
    const isUltra = existing.plan === "ultra";
    const isPaid = isUltra || existing.plan === "paid";
    return jsonResponse({
      balance: Number(existing.balance),
      plan: String(existing.plan),
      wallet_credit: 0,
      daily_limit: isUltra ? 150 : isPaid ? 15 : 6,
      daily_tokens_used: 0,
      daily_token_limit: isUltra ? 15_000_000 : isPaid ? 5_000_000 : 0,
      daily_quota_used: 0,
      daily_quota_limit: isUltra ? 15_000_000 : isPaid ? 5_000_000 : 0,
      free_daily_quota_used: 0,
      free_daily_quota_limit: 0,
      free_starter_quota: 1_000_000,
      pass_quota_remaining: 0,
      pass_quota_total: 0,
      quota_wallet: 0,
      debt_units: 0,
      payg_mode: true,
      coin_quota_units: 250_000,
      max_steps: isUltra ? 700 : isPaid ? 70 : 40,
      is_ultra: isUltra,
      is_paid: isPaid,
      payment_link: DEFAULT_PAYMENT_LINK,
      pay_url: envPayUrl || DEFAULT_PAYMENT_LINK,
      provider_url: envProviderUrl || null,
    });
  }

  return jsonResponse({
    balance: 6,
    wallet_credit: 0,
    daily_limit: 6,
    daily_tokens_used: 0,
    daily_token_limit: 0,
    daily_quota_used: 0,
    daily_quota_limit: 0,
    free_daily_quota_used: 0,
    free_daily_quota_limit: 0,
    free_starter_quota: 1_000_000,
    pass_quota_remaining: 0,
    pass_quota_total: 0,
    quota_wallet: 1_000_000,
    debt_units: 0,
    payg_mode: true,
    coin_quota_units: 250_000,
    max_steps: 40,
    plan: "free",
    is_ultra: false,
    is_paid: false,
    payment_link: DEFAULT_PAYMENT_LINK,
    pay_url: envPayUrl || DEFAULT_PAYMENT_LINK,
    provider_url: envProviderUrl || null,
  });
});
