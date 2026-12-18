// Supabase Edge Function: mobile-admin
// Powers the in-app Admin Panel inside Openmi-Android while sharing the
// existing Openmi-cli Supabase database (`app_settings`, `user_credits`, `payment_requests`,
// `app_announcements`, `app_notifications`, `admin_audit_logs`).
//
// Authorization:
//   Requires a valid Supabase user JWT AND at least one of:
//   1. user.app_metadata.role === "admin" (or user.app_metadata.is_admin === true)
//   2. user.email listed in env `OPENMI_ADMIN_EMAILS` (comma-separated) or `app_settings.admin_emails`
//   3. Header `X-Openmi-Admin-Passphrase` matching env `ADMIN_PASSPHRASE` (timing-safe)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { notifyPaymentReview } from "../_shared/email.ts";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info, x-openmi-admin-passphrase",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function maskApiKey(key: string): string {
  const k = (key || "").trim();
  if (!k) return "";
  if (k.length <= 8) return "••••";
  return `${k.slice(0, 4)}••••${k.slice(-4)}`;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return jsonResponse({ ok: true }, 200);
  if (req.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "unconfigured", message: "Missing Supabase service configuration." }, 503);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const authHeader = req.headers.get("Authorization") ?? "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!bearer) return jsonResponse({ error: "unauthorized", message: "Missing bearer token." }, 401);

  // Service-role-only passphrase verification endpoint so the Website Admin Panel
  // validates against the single Supabase ADMIN_PASSPHRASE secret without duplicating it.
  if (timingSafeEqual(bearer, serviceRoleKey)) {
    let svcBody: Record<string, unknown> = {};
    try {
      svcBody = (await req.json()) as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: "invalid_json", message: "Expected JSON body." }, 400);
    }
    const svcAction = String(svcBody.action ?? "").trim();
    if (svcAction === "verify_passphrase") {
      const expectedPass = (Deno.env.get("ADMIN_PASSPHRASE") ?? "").trim();
      const candidate = String(svcBody.passphrase ?? "").trim();
      const configured = Boolean(expectedPass);
      const valid = configured && Boolean(candidate) && timingSafeEqual(candidate, expectedPass);
      return jsonResponse({ configured, valid }, 200);
    }
    return jsonResponse({ error: "unknown_action", message: "Unsupported service-role action." }, 400);
  }

  const { data: userData, error: userErr } = await admin.auth.getUser(bearer);
  if (userErr || !userData?.user) {
    return jsonResponse({ error: "unauthorized", message: "Invalid or expired session." }, 401);
  }
  const caller = userData.user;
  const callerEmail = (caller.email ?? "").trim().toLowerCase();

  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "invalid_json", message: "Expected JSON body." }, 400);
  }
  const action = String(body.action ?? "").trim();

  // Check admin eligibility
  const envEmails = (Deno.env.get("OPENMI_ADMIN_EMAILS") ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const expectedPass = (Deno.env.get("ADMIN_PASSPHRASE") ?? "").trim();
  const providedPass = (req.headers.get("X-Openmi-Admin-Passphrase") ?? "").trim();

  const { data: cfgRow } = await admin.from("app_settings").select("*").eq("id", 1).maybeSingle();
  const dbAdminEmails = Array.isArray(cfgRow?.admin_emails)
    ? (cfgRow.admin_emails as string[]).map((e) => e.trim().toLowerCase())
    : [];

  const isRoleAdmin =
    String(caller.app_metadata?.role ?? "").toLowerCase() === "admin" ||
    caller.app_metadata?.is_admin === true;
  const isEmailAdmin =
    Boolean(callerEmail) && (envEmails.includes(callerEmail) || dbAdminEmails.includes(callerEmail));
  const isPassAdmin =
    Boolean(expectedPass) && Boolean(providedPass) && timingSafeEqual(providedPass, expectedPass);

  const isAdmin = isRoleAdmin || isEmailAdmin || isPassAdmin;

  if (action === "whoami") {
    return jsonResponse({ is_admin: isAdmin, email: callerEmail });
  }
  if (!isAdmin) {
    return jsonResponse({ error: "forbidden", message: "Administrator access required." }, 403);
  }

  // Best-effort audit logger (never breaks an admin action if table isn't migrated yet)
  const recordAudit = async (act: string, target: string, details: Record<string, unknown> = {}) => {
    try {
      await admin.from("admin_audit_logs").insert({
        actor_id: caller.id,
        actor_email: callerEmail || caller.id,
        action: act,
        target,
        details,
      });
    } catch {
      // ignore if migration not yet applied
    }
  };

  // ==================== DASHBOARD ====================
  if (action === "dashboard") {
    const since30dIso = new Date(Date.now() - 30 * 86400_000).toISOString();
    const [{ data: usersPage }, { data: creditRows }, { data: payRows }, { data: rev30Rows }, { data: usage30Rows }] =
      await Promise.all([
        admin.auth.admin.listUsers({ page: 1, perPage: 1000 }),
        admin.from("user_credits").select("user_id, plan, paid_until, ultra_until, total_tokens_used"),
        admin
          .from("payment_requests")
          .select(
            "id, user_id, plan_id, amount_myr, reference, note, receipt_path, status, source, intent_code, credit_granted, decision_note, created_at",
          )
          .order("created_at", { ascending: false })
          .limit(50),
        admin
          .from("payment_requests")
          .select("amount_myr, status, created_at")
          .in("status", ["approved", "converted"])
          .gte("created_at", since30dIso)
          .limit(5000),
        admin
          .from("credit_ledger")
          .select("unit_delta, wallet_delta, created_at")
          .eq("kind", "token_charge")
          .gte("created_at", since30dIso)
          .limit(10000),
      ]);

    const authUsers = usersPage?.users ?? [];
    const emailById = new Map<string, string>(authUsers.map((u) => [u.id, u.email ?? ""]));
    const nowMs = Date.now();
    let activePaid = 0;
    let activeUltra = 0;
    let totalTokens = 0;
    let bannedUsers = 0;
    for (const u of authUsers) {
      const bannedUntil = (u as { banned_until?: string | null }).banned_until;
      if (bannedUntil && Date.parse(bannedUntil) > nowMs) bannedUsers++;
    }
    for (const r of creditRows ?? []) {
      totalTokens += Number(r.total_tokens_used ?? 0);
      const uMs = r.ultra_until ? Date.parse(r.ultra_until) : 0;
      const pMs = r.paid_until ? Date.parse(r.paid_until) : 0;
      if (uMs > nowMs) activeUltra++;
      else if (pMs > nowMs) activePaid++;
    }

    let revenue = 0;
    let pending = 0;
    const rawPayments = payRows ?? [];
    const recentPayments = await Promise.all(
      rawPayments.map(async (p, idx) => {
        if (p.status === "approved" || p.status === "converted") revenue += Number(p.amount_myr ?? 0);
        if (p.status === "pending") pending++;
        let receiptUrl: string | null = null;
        if (p.receipt_path && (p.status === "pending" || idx < 20)) {
          try {
            const { data: signed } = await admin.storage
              .from("receipts")
              .createSignedUrl(String(p.receipt_path), 600);
            receiptUrl = signed?.signedUrl ?? null;
          } catch {
            receiptUrl = null;
          }
        }
        return {
          ...p,
          user_email: emailById.get(p.user_id) ?? "",
          receipt_url: receiptUrl,
        };
      }),
    );

    const cogsUsdPerM = Number(cfgRow?.cogs_usd_per_million_units ?? 0.5);
    const myrPerUsd = Number(cfgRow?.myr_per_usd ?? 4.45);
    const grossRevenueMyr30d = (rev30Rows ?? []).reduce(
      (sum, r) => sum + Math.max(0, Number(r.amount_myr ?? 0)),
      0,
    );
    const totalUnits30d = (usage30Rows ?? []).reduce((sum, r) => {
      const u = Number(r.unit_delta);
      const fallback = Number(r.wallet_delta);
      const val = Number.isFinite(u) && u !== 0 ? Math.abs(u) : Math.abs(fallback || 0);
      return sum + val;
    }, 0);
    const estCogsUsd30d = (totalUnits30d / 1_000_000) * cogsUsdPerM;
    const estCogsMyr30d = estCogsUsd30d * myrPerUsd;
    const estGrossMarginPct =
      grossRevenueMyr30d > 0
        ? ((grossRevenueMyr30d - estCogsMyr30d) / grossRevenueMyr30d) * 100
        : totalUnits30d > 0
          ? -100
          : 100;

    return jsonResponse({
      total_users: authUsers.length,
      banned_users: bannedUsers,
      active_paid_users: activePaid,
      active_ultra_users: activeUltra,
      total_tokens_used: totalTokens,
      total_revenue_myr: Math.round(revenue * 100) / 100,
      pending_payments: pending,
      ai_enabled: cfgRow ? cfgRow.ai_enabled !== false : true,
      maintenance_mode: Boolean(cfgRow?.maintenance_mode ?? false),
      topup_paused: Boolean(cfgRow?.topup_paused ?? false),
      financial_kpis: {
        window_days: 30,
        gross_revenue_myr: Math.round(grossRevenueMyr30d * 100) / 100,
        total_units_30d: totalUnits30d,
        est_cogs_usd: Math.round(estCogsUsd30d * 100) / 100,
        est_cogs_myr: Math.round(estCogsMyr30d * 100) / 100,
        est_gross_margin_pct: Math.round(estGrossMarginPct * 10) / 10,
        cogs_usd_per_million_units: cogsUsdPerM,
        myr_per_usd: myrPerUsd,
      },
      recent_payments: recentPayments,
    });
  }

  // ==================== USERS ====================
  if (action === "list_users") {
    const q = String(body.query ?? "").trim().toLowerCase();
    const [{ data: usersPage }, { data: creditRows }] = await Promise.all([
      admin.auth.admin.listUsers({ page: 1, perPage: 200 }),
      admin
        .from("user_credits")
        .select(
          "user_id, plan, quota_wallet, pass_quota_remaining, pass_quota_total, wallet_credit, total_tokens_used, daily_tokens_used, debt_units, paid_until, ultra_until",
        ),
    ]);
    const creditMap = new Map((creditRows ?? []).map((r) => [r.user_id, r]));
    const nowMs = Date.now();
    const list = (usersPage?.users ?? [])
      .filter((u) => {
        if (!q) return true;
        return (u.email ?? "").toLowerCase().includes(q) || u.id.toLowerCase().includes(q);
      })
      .slice(0, 100)
      .map((u) => {
        const c = creditMap.get(u.id);
        const bannedUntil = (u as { banned_until?: string | null }).banned_until;
        const isBanned = Boolean(bannedUntil && Date.parse(bannedUntil) > nowMs);
        const uEmail = (u.email ?? "").trim().toLowerCase();
        const uIsAdmin =
          String(u.app_metadata?.role ?? "").toLowerCase() === "admin" ||
          u.app_metadata?.is_admin === true ||
          (Boolean(uEmail) && (envEmails.includes(uEmail) || dbAdminEmails.includes(uEmail)));
        return {
          id: u.id,
          email: u.email ?? "",
          plan: c?.plan ?? "free",
          is_banned: isBanned,
          is_admin: uIsAdmin,
          quota_wallet: Number(c?.quota_wallet ?? 0),
          pass_quota_remaining: Number(c?.pass_quota_remaining ?? 0),
          pass_quota_total: Number(c?.pass_quota_total ?? 0),
          wallet_credit: Number(c?.wallet_credit ?? 0),
          total_tokens_used: Number(c?.total_tokens_used ?? 0),
          daily_tokens_used: Number(c?.daily_tokens_used ?? 0),
          debt_units: Number(c?.debt_units ?? 0),
          paid_until: c?.paid_until ?? null,
          ultra_until: c?.ultra_until ?? null,
          created_at: u.created_at ?? "",
        };
      });
    return jsonResponse({ users: list });
  }

  if (action === "ban_user") {
    const targetId = String(body.user_id ?? "").trim();
    const banned = Boolean(body.banned);
    if (!targetId) return jsonResponse({ error: "invalid_user" }, 400);
    const { error } = await admin.auth.admin.updateUserById(targetId, {
      ban_duration: banned ? "876000h" : "none",
    });
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit(banned ? "ban_user" : "unban_user", targetId, { banned });
    return jsonResponse({ ok: true });
  }

  if (action === "set_user_role") {
    const targetId = String(body.user_id ?? "").trim();
    const makeAdmin = Boolean(body.is_admin);
    if (!targetId) return jsonResponse({ error: "invalid_user" }, 400);
    const { data: existing, error: getErr } = await admin.auth.admin.getUserById(targetId);
    if (getErr || !existing?.user) {
      return jsonResponse({ error: "not_found", message: getErr?.message ?? "User not found." }, 404);
    }
    const prevMeta = (existing.user.app_metadata ?? {}) as Record<string, unknown>;
    const { error } = await admin.auth.admin.updateUserById(targetId, {
      app_metadata: {
        ...prevMeta,
        role: makeAdmin ? "admin" : "user",
        is_admin: makeAdmin,
      },
    });
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("set_user_role", existing.user.email ?? targetId, { is_admin: makeAdmin });
    return jsonResponse({ ok: true, is_admin: makeAdmin });
  }

  if (action === "grant_quota") {
    const targetId = String(body.user_id ?? "").trim();
    const delta = Math.trunc(Number(body.units_delta ?? 0));
    const note = String(body.note ?? "Admin manual token grant").trim();
    if (!targetId) return jsonResponse({ error: "invalid_user" }, 400);
    const { data, error } = await admin.rpc("admin_adjust_quota_wallet", {
      p_user_id: targetId,
      p_units_delta: delta,
      p_note: note,
    });
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("grant_quota", targetId, { units_delta: delta, note });
    return jsonResponse(data ?? { ok: true });
  }

  if (action === "adjust_coins") {
    const targetId = String(body.user_id ?? "").trim();
    const delta = Math.trunc(Number(body.coin_delta ?? 0));
    const note = String(body.note ?? "Admin coin adjustment").trim();
    if (!targetId) return jsonResponse({ error: "invalid_user" }, 400);
    const { data, error } = await admin.rpc("admin_adjust_wallet_coins", {
      p_user_id: targetId,
      p_coin_delta: delta,
      p_note: note,
    });
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("adjust_coins", targetId, { coin_delta: delta, note });
    return jsonResponse(data ?? { ok: true });
  }

  if (action === "reset_user_usage") {
    const targetId = String(body.user_id ?? "").trim();
    const clearDebt = body.clear_debt !== false;
    const note = String(body.note ?? "Admin reset usage").trim();
    if (!targetId) return jsonResponse({ error: "invalid_user" }, 400);
    const { data, error } = await admin.rpc("admin_reset_user_usage", {
      p_user_id: targetId,
      p_clear_debt: clearDebt,
      p_note: note,
    });
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("reset_user_usage", targetId, { clear_debt: clearDebt, note });
    return jsonResponse(data ?? { ok: true });
  }

  if (action === "user_ledger") {
    const targetId = String(body.user_id ?? "").trim();
    if (!targetId) return jsonResponse({ error: "invalid_user" }, 400);
    const { data, error } = await admin
      .from("credit_ledger")
      .select("id, kind, coin_delta, unit_delta, reference, note, created_at")
      .eq("user_id", targetId)
      .order("created_at", { ascending: false })
      .limit(25);
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    return jsonResponse({ entries: data ?? [] });
  }

  if (action === "set_pass") {
    const targetId = String(body.user_id ?? "").trim();
    const tier = String(body.tier ?? "paid").trim();
    const days = Math.max(0, Math.floor(Number(body.days ?? 30)));
    const defaultBundleUnits = tier.toLowerCase() === "ultra" ? 200_000_000 : 50_000_000;
    const bundleUnits = Math.max(0, Math.floor(Number(body.bundle_units ?? defaultBundleUnits)));
    const note = String(body.note ?? "Admin manual bundle grant").trim();
    if (!targetId) return jsonResponse({ error: "invalid_user" }, 400);
    const { data, error } = await admin.rpc("admin_grant_custom_bundle", {
      p_user_id: targetId,
      p_tier: tier,
      p_days: days,
      p_bundle_units: bundleUnits,
      p_note: note,
    });
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("set_pass", targetId, { tier, days, bundle_units: bundleUnits, note });
    return jsonResponse(data ?? { ok: true });
  }

  // ==================== PAYMENTS REVIEW & WEBHOOK SIMULATOR ====================
  if (action === "simulate_webhook") {
    const amountNum = Number(body.amount);
    if (!Number.isFinite(amountNum) || amountNum < 0) {
      return jsonResponse({ error: "invalid_amount", message: "Valid non-negative amount is required." }, 400);
    }
    const currency = String(body.currency ?? "MYR").trim().toUpperCase() || "MYR";
    const supporterEmail = String(body.supporter_email ?? "").trim();
    const message = String(body.message ?? "").trim();
    const externalId =
      String(body.external_id ?? "").trim() ||
      `SIM-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const codeMatch = message.match(/\b(OM-[A-Z0-9]{6})\b/i);
    const intentCode = codeMatch ? codeMatch[1].toUpperCase() : null;

    const { data: simRes, error: simErr } = await admin.rpc("process_sociabuzz_webhook", {
      p_external_id: externalId,
      p_amount: amountNum,
      p_currency: currency,
      p_supporter_name: "Admin Simulator",
      p_supporter_email: supporterEmail,
      p_message: message,
      p_intent_code: intentCode,
      p_raw_payload: {
        simulated: true,
        id: externalId,
        amount_raw: amountNum,
        currency,
        email_supporter: supporterEmail,
        message,
      },
    });
    if (simErr) {
      return jsonResponse({ error: "db_error", message: simErr.message }, 500);
    }

    if (simRes?.status === "auto_approved" && simRes?.user_id) {
      await notifyPaymentReview(admin, {
        userId: String(simRes.user_id),
        decision: "approved",
        planId: String(simRes.plan_id ?? "pass-30"),
        reference: externalId,
        paidUntil: simRes.paid_until ?? null,
        creditGranted: Number(simRes.credit_granted ?? 0),
        unitsGranted: Number(simRes.units_granted ?? 0),
        decisionNote: `Simulated SociaBuzz payment (${currency} ${amountNum}) verified.`,
      });
    }

    await recordAudit("simulate_webhook", externalId, {
      amount: amountNum,
      currency,
      supporter_email: supporterEmail,
      status: simRes?.status ?? "unknown",
    });

    return jsonResponse({ ok: true, external_id: externalId, result: simRes });
  }

  if (action === "review_payment" || action === "approve_payment" || action === "reject_payment") {
    const paymentId = String(body.payment_id ?? body.id ?? "").trim();
    const note = String(body.decision_note ?? body.note ?? "").trim().slice(0, 500);
    const notifyUser = body.notify_user !== false;
    if (!paymentId) return jsonResponse({ error: "invalid_payment_id" }, 400);

    const decision =
      action === "approve_payment"
        ? "approved"
        : action === "reject_payment"
          ? "rejected"
          : String(body.decision ?? "").trim().toLowerCase();
    if (!["approved", "rejected", "converted"].includes(decision)) {
      return jsonResponse({ error: "invalid_decision", message: "Decision must be approved, rejected, or converted." }, 400);
    }

    const creditRaw = body.credit_granted;
    const bonusCredit =
      creditRaw !== undefined && creditRaw !== null && creditRaw !== ""
        ? Math.min(100000, Math.max(0, Math.floor(Number(creditRaw) || 0)))
        : null;

    const overridePlanRaw = String(body.override_plan_id ?? "").trim();
    const overridePlan = ["pass-15", "pass-30", "ultra-30", "wallet-topup"].includes(overridePlanRaw)
      ? overridePlanRaw
      : null;

    const { data: reqRow, error: fetchErr } = await admin
      .from("payment_requests")
      .select("*")
      .eq("id", paymentId)
      .maybeSingle();
    if (fetchErr || !reqRow) return jsonResponse({ error: "not_found", message: "Payment not found." }, 404);

    if (reqRow.status !== "pending") {
      return jsonResponse(
        { error: "already_decided", message: `Payment is already ${reqRow.status}.` },
        409,
      );
    }

    // Prefer atomic review_payment_request RPC (supports override_plan_id, bonus credits, convert-to-coins)
    const { data: rpcRes, error: rpcErr } = await admin.rpc("review_payment_request", {
      p_id: paymentId,
      p_decision: decision,
      p_note: note,
      p_credit: bonusCredit,
      p_decided_by: callerEmail || caller.id,
      p_override_plan_id: overridePlan,
    });

    let effectivePlan = overridePlan || String(reqRow.plan_id ?? "pass-30");
    let finalCredit = bonusCredit ?? 0;
    let finalUnits = 0;
    let finalPaidUntil: string | null = null;

    if (!rpcErr && rpcRes) {
      effectivePlan = String(rpcRes.request?.plan_id ?? effectivePlan);
      finalCredit = Number(rpcRes.credit_granted ?? finalCredit);
      finalUnits = Number(rpcRes.units_granted ?? 0);
      finalPaidUntil = rpcRes.paid_until ? String(rpcRes.paid_until) : null;
    } else {
      // Graceful fallback if review_payment_request RPC is not yet deployed
      if (decision === "rejected") {
        const { error } = await admin
          .from("payment_requests")
          .update({
            status: "rejected",
            decided_by: callerEmail || caller.id,
            decided_at: new Date().toISOString(),
            decision_note: note || "Rejected by admin",
          })
          .eq("id", paymentId)
          .eq("status", "pending");
        if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
      } else if (decision === "converted" || effectivePlan === "wallet-topup") {
        const coinsToAdd = bonusCredit !== null ? bonusCredit : Math.max(1, Math.floor(Number(reqRow.amount_myr ?? 0)));
        finalCredit = coinsToAdd;
        const { error: coinErr } = await admin.rpc("admin_adjust_wallet_coins", {
          p_user_id: reqRow.user_id,
          p_coin_delta: coinsToAdd,
          p_note: note || `Converted payment ${reqRow.reference} to +${coinsToAdd} coins`,
        });
        if (coinErr) return jsonResponse({ error: "db_error", message: coinErr.message }, 500);
        const { error: updateErr } = await admin
          .from("payment_requests")
          .update({
            status: decision,
            plan_id: effectivePlan,
            credit_granted: coinsToAdd,
            decided_by: callerEmail || caller.id,
            decided_at: new Date().toISOString(),
            decision_note: note || "Converted via Openmi Android Admin",
          })
          .eq("id", paymentId);
        if (updateErr) return jsonResponse({ error: "db_error", message: updateErr.message }, 500);
      } else {
        const tier = effectivePlan === "ultra-30" ? "ultra" : "paid";
        const days = effectivePlan === "pass-15" ? 15 : 30;
        finalUnits =
          effectivePlan === "pass-15"
            ? Number(cfgRow?.pass_15_quota ?? 25_000_000)
            : effectivePlan === "ultra-30"
              ? Number(cfgRow?.ultra_30_quota ?? 200_000_000)
              : Number(cfgRow?.pass_30_quota ?? 50_000_000);

        const { error: grantErr } = await admin.rpc("admin_grant_custom_bundle", {
          p_user_id: reqRow.user_id,
          p_tier: tier,
          p_days: days,
          p_bundle_units: finalUnits,
          p_note: `Approved payment ${reqRow.intent_code || reqRow.reference}`,
        });
        if (grantErr) return jsonResponse({ error: "db_error", message: grantErr.message }, 500);

        if (bonusCredit && bonusCredit > 0) {
          await admin.rpc("admin_adjust_wallet_coins", {
            p_user_id: reqRow.user_id,
            p_coin_delta: bonusCredit,
            p_note: `Bonus coins for payment ${reqRow.reference}`,
          });
        }

        const { error: updateErr } = await admin
          .from("payment_requests")
          .update({
            status: "approved",
            plan_id: effectivePlan,
            credit_granted: finalCredit,
            decided_by: callerEmail || caller.id,
            decided_at: new Date().toISOString(),
            decision_note: note || "Approved via Openmi Android Admin",
          })
          .eq("id", paymentId);
        if (updateErr) return jsonResponse({ error: "db_error", message: updateErr.message }, 500);
      }
    }

    await recordAudit(`payment_${decision}`, paymentId, {
      user_id: reqRow.user_id,
      plan_id: effectivePlan,
      override_plan_id: overridePlan,
      credit_granted: finalCredit,
      units_granted: finalUnits,
      note,
    });

    if (notifyUser) {
      // 1. In-app notification
      try {
        const title =
          decision === "approved"
            ? "Payment Approved!"
            : decision === "converted"
              ? "Payment Converted to Credits"
              : "Payment Request Rejected";
        const notifBody =
          decision === "approved"
            ? `Your ${effectivePlan} pass is now active.${finalCredit > 0 ? ` (+${finalCredit} bonus coins)` : ""}${note ? ` Note: ${note}` : ""}`
            : decision === "converted"
              ? `Your payment (${reqRow.reference}) was converted to +${finalCredit} wallet coins.${note ? ` Note: ${note}` : ""}`
              : note || `Your payment request (${reqRow.intent_code || reqRow.reference}) could not be verified.`;
        await admin.from("app_notifications").insert({
          target_user_id: reqRow.user_id,
          title,
          body: notifBody,
          severity: decision === "rejected" ? "warning" : "success",
          created_by: callerEmail || caller.id,
        });
      } catch {
        // ignore if notifications table not yet migrated
      }

      // 2. Transactional email notice via Resend
      await notifyPaymentReview(admin, {
        userId: String(reqRow.user_id),
        decision,
        planId: effectivePlan,
        reference: String(reqRow.reference ?? ""),
        paidUntil: finalPaidUntil,
        creditGranted: finalCredit,
        unitsGranted: finalUnits,
        decisionNote: note,
      });
    }

    return jsonResponse({ ok: true, result: rpcRes ?? { decision, plan_id: effectivePlan, credit_granted: finalCredit } });
  }

  // ==================== SETTINGS & AI PROVIDERS ====================
  const sanitizeSettings = (row: Record<string, unknown> | null) => {
    const r = row ?? {};
    const rawModels = Array.isArray(r.models) ? (r.models as Record<string, unknown>[]) : [];
    const rawAdminEmails = Array.isArray(r.admin_emails)
      ? (r.admin_emails as string[]).map((e) => String(e).trim().toLowerCase()).filter(Boolean)
      : [];
    return {
      ai_enabled: r.ai_enabled !== false,
      maintenance_mode: Boolean(r.maintenance_mode ?? false),
      maintenance_message: String(r.maintenance_message ?? ""),
      min_app_version: String(r.min_app_version ?? ""),
      force_update: Boolean(r.force_update ?? false),
      signups_enabled: r.signups_enabled !== false,
      byok_enabled: r.byok_enabled !== false,
      linux_terminal_enabled: r.linux_terminal_enabled !== false,
      admin_emails: rawAdminEmails,
      llm_base_url: String(r.llm_base_url ?? "https://openrouter.ai/api/v1"),
      llm_api_key_hint: maskApiKey(String(r.llm_api_key ?? "")),
      llm_default_model: String(r.llm_default_model ?? "openai/gpt-4o-mini"),
      system_prompt: String(r.system_prompt ?? ""),
      free_starter_quota: Number(r.free_starter_quota ?? 2_000_000),
      pass_15_quota: Number(r.pass_15_quota ?? 25_000_000),
      pass_30_quota: Number(r.pass_30_quota ?? 50_000_000),
      ultra_30_quota: Number(r.ultra_30_quota ?? 200_000_000),
      pass_15_coin_cost: Number(r.pass_15_coin_cost ?? 15),
      pass_30_coin_cost: Number(r.pass_30_coin_cost ?? 29),
      ultra_30_coin_cost: Number(r.ultra_30_coin_cost ?? 89),
      coin_quota_units: Number(r.coin_quota_units ?? 250_000),
      free_max_steps: Number(r.free_max_steps ?? 40),
      paid_max_steps: Number(r.paid_max_steps ?? 70),
      payment_link: String(r.payment_link ?? "https://sociabuzz.com/minetallestmc/tribe"),
      pay_url: String(r.pay_url ?? "https://www.openmi.space/pay"),
      topup_paused: Boolean(r.topup_paused ?? false),
      models: rawModels.map((m) => ({
        id: String(m.id ?? ""),
        label: String(m.label ?? m.id ?? ""),
        display_name: String(m.display_name ?? ""),
        description: String(m.description ?? ""),
        base_url: String(m.base_url ?? ""),
        api_key: "",
        api_key_hint: maskApiKey(String(m.api_key ?? "")),
        context_window: Number(m.context_window ?? 128_000),
        token_multiplier: Number(m.token_multiplier ?? 1.0),
        credit_cost: Number(m.credit_cost ?? 3),
        paid_only: Boolean(m.ultra_only ?? false) || Boolean(m.paid_only ?? false),
        ultra_only: Boolean(m.ultra_only ?? false),
        free_unlimited: Boolean(m.free_unlimited ?? false),
        requires_data_consent: Boolean(m.requires_data_consent ?? false),
        secret_daily_token_limit: Math.max(0, Math.floor(Number(m.secret_daily_token_limit ?? 0) || 0)),
        secret_daily_request_limit: Math.max(0, Math.floor(Number(m.secret_daily_request_limit ?? 0) || 0)),
        ...(typeof m.supports_vision === "boolean" ? { supports_vision: m.supports_vision } : {}),
      })),
    };
  };

  if (action === "get_settings") {
    return jsonResponse(sanitizeSettings(cfgRow as Record<string, unknown> | null));
  }

  if (action === "save_settings") {
    const existingModels = Array.isArray(cfgRow?.models)
      ? (cfgRow.models as Record<string, unknown>[])
      : [];
    const existingById = new Map(existingModels.map((m) => [String(m.id ?? "").trim(), m]));

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof body.ai_enabled === "boolean") patch.ai_enabled = body.ai_enabled;
    if (typeof body.maintenance_mode === "boolean") patch.maintenance_mode = body.maintenance_mode;
    if (typeof body.maintenance_message === "string") patch.maintenance_message = body.maintenance_message.trim().slice(0, 500);
    if (typeof body.min_app_version === "string") patch.min_app_version = body.min_app_version.trim().slice(0, 32);
    if (typeof body.force_update === "boolean") patch.force_update = body.force_update;
    if (typeof body.signups_enabled === "boolean") patch.signups_enabled = body.signups_enabled;
    if (typeof body.byok_enabled === "boolean") patch.byok_enabled = body.byok_enabled;
    if (typeof body.linux_terminal_enabled === "boolean") patch.linux_terminal_enabled = body.linux_terminal_enabled;
    if (Array.isArray(body.admin_emails)) {
      patch.admin_emails = Array.from(
        new Set(
          (body.admin_emails as unknown[])
            .map((e) => String(e ?? "").trim().toLowerCase())
            .filter((e) => e.includes("@")),
        ),
      );
    }
    if (typeof body.llm_base_url === "string" && body.llm_base_url.trim()) {
      patch.llm_base_url = body.llm_base_url.trim().replace(/\/+$/, "");
    }
    if (typeof body.llm_api_key === "string" && body.llm_api_key.trim()) {
      patch.llm_api_key = body.llm_api_key.trim();
    }
    if (typeof body.llm_default_model === "string" && body.llm_default_model.trim()) {
      patch.llm_default_model = body.llm_default_model.trim();
    }
    if (typeof body.system_prompt === "string") patch.system_prompt = body.system_prompt;
    if (typeof body.free_starter_quota === "number") patch.free_starter_quota = Math.max(0, Math.floor(body.free_starter_quota));
    if (typeof body.pass_15_quota === "number") patch.pass_15_quota = Math.max(0, Math.floor(body.pass_15_quota));
    if (typeof body.pass_30_quota === "number") patch.pass_30_quota = Math.max(0, Math.floor(body.pass_30_quota));
    if (typeof body.ultra_30_quota === "number") patch.ultra_30_quota = Math.max(0, Math.floor(body.ultra_30_quota));
    if (typeof body.pass_15_coin_cost === "number") patch.pass_15_coin_cost = Math.max(1, Math.floor(body.pass_15_coin_cost));
    if (typeof body.pass_30_coin_cost === "number") patch.pass_30_coin_cost = Math.max(1, Math.floor(body.pass_30_coin_cost));
    if (typeof body.ultra_30_coin_cost === "number") patch.ultra_30_coin_cost = Math.max(1, Math.floor(body.ultra_30_coin_cost));
    if (typeof body.coin_quota_units === "number") patch.coin_quota_units = Math.max(1000, Math.floor(body.coin_quota_units));
    if (typeof body.free_max_steps === "number") patch.free_max_steps = Math.max(1, Math.floor(body.free_max_steps));
    if (typeof body.paid_max_steps === "number") patch.paid_max_steps = Math.max(1, Math.floor(body.paid_max_steps));
    if (typeof body.payment_link === "string" && /^https?:\/\//i.test(body.payment_link.trim())) {
      patch.payment_link = body.payment_link.trim();
    }
    if (typeof body.pay_url === "string" && /^https?:\/\//i.test(body.pay_url.trim())) {
      patch.pay_url = body.pay_url.trim();
    }
    if (typeof body.topup_paused === "boolean") patch.topup_paused = body.topup_paused;

    if (Array.isArray(body.models)) {
      patch.models = (body.models as Record<string, unknown>[])
        .filter((m) => m && typeof m.id === "string" && m.id.trim())
        .map((m) => {
          const id = String(m.id).trim();
          const prev = existingById.get(id);
          const incomingKey = typeof m.api_key === "string" ? m.api_key.trim() : "";
          const supportsVision =
            typeof m.supports_vision === "boolean"
              ? m.supports_vision
              : typeof prev?.supports_vision === "boolean"
                ? prev.supports_vision
                : undefined;
          const freeUnlimited =
            typeof m.free_unlimited === "boolean"
              ? m.free_unlimited
              : Boolean(prev?.free_unlimited ?? false);
          const requiresDataConsent =
            typeof m.requires_data_consent === "boolean"
              ? m.requires_data_consent
              : Boolean(prev?.requires_data_consent ?? false);
          const secretDailyTokenLimit =
            typeof m.secret_daily_token_limit === "number" && Number.isFinite(m.secret_daily_token_limit)
              ? Math.max(0, Math.floor(m.secret_daily_token_limit))
              : Math.max(0, Math.floor(Number(prev?.secret_daily_token_limit ?? 0) || 0));
          const secretDailyRequestLimit =
            typeof m.secret_daily_request_limit === "number" && Number.isFinite(m.secret_daily_request_limit)
              ? Math.max(0, Math.floor(m.secret_daily_request_limit))
              : Math.max(0, Math.floor(Number(prev?.secret_daily_request_limit ?? 0) || 0));
          return {
            id,
            label: String(m.label || m.display_name || id).trim(),
            display_name: String(m.display_name || "").trim(),
            description: String(m.description || "").trim().slice(0, 140),
            base_url: typeof m.base_url === "string" ? m.base_url.trim().replace(/\/+$/, "") : "",
            api_key: incomingKey || String(prev?.api_key ?? ""),
            context_window: Math.max(1000, Math.floor(Number(m.context_window ?? 128_000))),
            token_multiplier: Math.max(0, Number(m.token_multiplier ?? 1.0)),
            credit_cost: Math.max(0, Math.floor(Number(m.credit_cost ?? 3))),
            paid_only: Boolean(m.ultra_only ?? false) || Boolean(m.paid_only ?? false),
            ultra_only: Boolean(m.ultra_only ?? false),
            free_unlimited: freeUnlimited,
            requires_data_consent: requiresDataConsent,
            secret_daily_token_limit: secretDailyTokenLimit,
            secret_daily_request_limit: secretDailyRequestLimit,
            ...(supportsVision !== undefined ? { supports_vision: supportsVision } : {}),
            fallbacks: Array.isArray(prev?.fallbacks) ? prev.fallbacks : [],
            ...(Array.isArray(m.free_pool_models)
              ? { free_pool_models: m.free_pool_models }
              : Array.isArray(prev?.free_pool_models)
                ? { free_pool_models: prev.free_pool_models }
                : {}),
          };
        });
    }

    // Only write columns that exist on the live app_settings row so missing/unmigrated
    // columns (e.g. free_max_steps) never trigger PostgREST schema cache errors.
    const safePatch: Record<string, unknown> = {};
    const knownCols = cfgRow ? new Set(Object.keys(cfgRow as Record<string, unknown>)) : null;
    for (const [k, v] of Object.entries(patch)) {
      if (!knownCols || knownCols.has(k)) {
        safePatch[k] = v;
      }
    }

    const { data: saved, error } = await admin
      .from("app_settings")
      .update(safePatch)
      .eq("id", 1)
      .select("*")
      .single();
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("save_settings", "app_settings", { keys: Object.keys(safePatch).filter((k) => k !== "llm_api_key") });
    return jsonResponse(sanitizeSettings(saved as Record<string, unknown>));
  }

  // ==================== NOTIFICATIONS (GLOBAL & PER-USER) ====================
  if (action === "list_notifications") {
    const { data, error } = await admin
      .from("app_notifications")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    return jsonResponse({ notifications: data ?? [] });
  }

  if (action === "send_notification") {
    const title = String(body.title ?? "").trim();
    const msgBody = String(body.body ?? "").trim();
    const severity = ["info", "success", "warning", "critical"].includes(String(body.severity))
      ? String(body.severity)
      : "info";
    const actionUrl = String(body.action_url ?? "").trim().slice(0, 500);
    const expiresHours = Number(body.expires_in_hours ?? 0);
    let targetUserId = typeof body.target_user_id === "string" && body.target_user_id.trim()
      ? body.target_user_id.trim()
      : null;
    let targetEmail = String(body.target_email ?? "").trim().toLowerCase();

    if (!title) return jsonResponse({ error: "invalid_title", message: "Notification title is required." }, 400);

    // If an email was supplied without user_id, resolve it
    if (!targetUserId && targetEmail) {
      const { data: usersPage } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
      const matched = (usersPage?.users ?? []).find(
        (u) => (u.email ?? "").trim().toLowerCase() === targetEmail,
      );
      if (!matched) {
        return jsonResponse({ error: "user_not_found", message: `No user found for '${targetEmail}'.` }, 404);
      }
      targetUserId = matched.id;
      targetEmail = matched.email ?? targetEmail;
    } else if (targetUserId && !targetEmail) {
      const { data: uData } = await admin.auth.admin.getUserById(targetUserId);
      targetEmail = uData?.user?.email ?? "";
    }

    const expiresAt =
      Number.isFinite(expiresHours) && expiresHours > 0
        ? new Date(Date.now() + expiresHours * 3600_000).toISOString()
        : null;

    const { data, error } = await admin
      .from("app_notifications")
      .insert({
        target_user_id: targetUserId,
        target_email: targetEmail,
        title,
        body: msgBody,
        severity,
        action_url: actionUrl,
        created_by: callerEmail || caller.id,
        expires_at: expiresAt,
      })
      .select("*")
      .single();
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("send_notification", targetEmail || targetUserId || "global", {
      title,
      severity,
      global: targetUserId === null,
    });
    return jsonResponse({ notification: data });
  }

  if (action === "delete_notification") {
    const id = String(body.id ?? "").trim();
    if (!id) return jsonResponse({ error: "invalid_id" }, 400);
    const { error } = await admin.from("app_notifications").delete().eq("id", id);
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("delete_notification", id, {});
    return jsonResponse({ ok: true });
  }

  // ==================== AUDIT LOGS ====================
  if (action === "list_audit_logs") {
    const { data, error } = await admin
      .from("admin_audit_logs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    return jsonResponse({ logs: data ?? [] });
  }

  // ==================== ANNOUNCEMENTS ====================
  if (action === "list_announcements") {
    const { data, error } = await admin
      .from("app_announcements")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(30);
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    return jsonResponse({ announcements: data ?? [] });
  }

  if (action === "save_announcement") {
    const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : null;
    const row = {
      title: String(body.title ?? "").trim(),
      body: String(body.body ?? "").trim(),
      severity: ["info", "warning", "critical"].includes(String(body.severity))
        ? String(body.severity)
        : "info",
      is_active: body.is_active !== false,
      updated_at: new Date().toISOString(),
    };
    const q = id
      ? admin.from("app_announcements").update(row).eq("id", id).select("*").single()
      : admin.from("app_announcements").insert(row).select("*").single();
    const { data, error } = await q;
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("save_announcement", id ?? "new", { title: row.title, is_active: row.is_active });
    return jsonResponse({ announcement: data });
  }

  if (action === "delete_announcement") {
    const id = String(body.id ?? "").trim();
    if (!id) return jsonResponse({ error: "invalid_id" }, 400);
    const { error } = await admin.from("app_announcements").delete().eq("id", id);
    if (error) return jsonResponse({ error: "db_error", message: error.message }, 500);
    await recordAudit("delete_announcement", id, {});
    return jsonResponse({ ok: true });
  }

  return jsonResponse({ error: "unknown_action", message: `Unknown action '${action}'.` }, 400);
});
