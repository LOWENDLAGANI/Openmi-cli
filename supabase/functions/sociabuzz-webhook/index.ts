// Supabase Edge Function: sociabuzz-webhook
// Receives SociaBuzz TRIBE / SHOP webhook POST notifications, verifies the
// shared webhook token, extracts any OM-XXXXXX payment intent code from the
// supporter message (with email fallback), and calls `process_sociabuzz_webhook`
// to atomically auto-grant passes or flag underpaid/non-MYR payments for review.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { notifyCoinsReceived, notifySettledReferralCoins } from "../_shared/coin_email.ts";

const INTENT_CODE_RE = /\b(OM-[A-Z0-9]{6})\b/i;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

const ALLOWED_TOKEN_HEADERS = new Set([
  "x-sociabuzz-token",
  "x-webhook-token",
  "x-callback-token",
  "authorization",
]);

function hasValidToken(req: Request, expectedToken: string): boolean {
  const candidates: string[] = [];

  for (const [key, val] of req.headers.entries()) {
    if (ALLOWED_TOKEN_HEADERS.has(key.toLowerCase())) {
      const cleaned = val.replace(/^Bearer\s+/i, "").trim();
      if (cleaned) candidates.push(cleaned);
    }
  }

  return candidates.some((c) => timingSafeEqual(c, expectedToken));
}

function parseNumericAmount(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[^0-9.,-]/g, "").replace(/,/g, "");
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return "";
}

Deno.serve(async (req: Request) => {
  if (req.method === "GET") {
    return jsonResponse({ ok: true, service: "sociabuzz-webhook" }, 200);
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const expectedToken = (Deno.env.get("SOCIABUZZ_WEBHOOK_TOKEN") || "").trim();
  if (!expectedToken) {
    console.error("SOCIABUZZ_WEBHOOK_TOKEN is not configured");
    return jsonResponse({ error: "Webhook not configured" }, 500);
  }

  let payload: Record<string, unknown> = {};
  try {
    const text = await req.text();
    payload = text.trim() ? JSON.parse(text) : {};
  } catch {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  if (!hasValidToken(req, expectedToken)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  // Handle explicit SociaBuzz "Test Notification" pings cleanly without dropping real supporters named "Test".
  const isTest = payload.is_test === true || payload.test === true;

  const externalId = pickString(payload, [
    "id",
    "transaction_id",
    "order_id",
    "inv_id",
    "reference",
  ]);

  if (isTest || !externalId) {
    return jsonResponse({ ok: true, status: "test_ping" }, 200);
  }

  const amount =
    parseNumericAmount(payload.amount_raw) ??
    parseNumericAmount(payload.amount_settled) ??
    parseNumericAmount(payload.amount) ??
    parseNumericAmount(payload.price) ??
    null;

  const currency =
    pickString(payload, ["currency", "currency_code", "settled_currency"]) || "MYR";
  const supporterName = pickString(payload, [
    "supporter",
    "supporter_name",
    "buyer_name",
    "name",
  ]);
  const supporterEmail = pickString(payload, [
    "email_supporter",
    "supporter_email",
    "buyer_email",
    "email",
  ]);
  const message = pickString(payload, ["message", "note", "comment", "description"]);

  const codeMatch = message.match(INTENT_CODE_RE);
  const intentCode = codeMatch ? codeMatch[1].toUpperCase() : null;

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!supabaseUrl || !serviceKey) {
    return jsonResponse({ error: "Supabase credentials missing" }, 500);
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await admin.rpc("process_sociabuzz_webhook", {
    p_external_id: externalId,
    p_amount: amount,
    p_currency: currency,
    p_supporter_name: supporterName,
    p_supporter_email: supporterEmail,
    p_message: message,
    p_intent_code: intentCode,
    p_raw_payload: payload,
  });

  if (error) {
    console.error("process_sociabuzz_webhook failed:", error);
    return jsonResponse({ error: error.message || "Processing failed" }, 500);
  }

  // Non-fatal confirmation email to the user when their pass or wallet coins are auto-granted.
  if (data?.status === "auto_approved" && data?.user_id) {
    const userId = String(data.user_id);
    const isWalletTopup = data.plan_id === "wallet-topup";
    const planLabel =
      data.plan_id === "ultra-30"
        ? "Ultra 30-day Pass"
        : data.plan_id === "pass-30"
          ? "30-day Paid Pass"
          : data.plan_id === "wallet-topup"
            ? "PAYG Quota Top-Up"
            : "15-day Paid Pass";

    let creditGranted = 0;
    let walletBalance: number | null = null;
    let quotaWalletBalance: number | null = null;
    try {
      const [reqLookup, credLookup] = await Promise.all([
        data.payment_request_id
          ? admin
              .from("payment_requests")
              .select("credit_granted")
              .eq("id", String(data.payment_request_id))
              .maybeSingle()
          : Promise.resolve({ data: null }),
        admin
          .from("user_credits")
          .select("wallet_credit, quota_wallet")
          .eq("user_id", userId)
          .maybeSingle(),
      ]);
      if (reqLookup?.data && typeof reqLookup.data.credit_granted === "number") {
        creditGranted = Math.max(0, Math.floor(reqLookup.data.credit_granted));
      }
      if (credLookup?.data && typeof credLookup.data.wallet_credit === "number") {
        walletBalance = credLookup.data.wallet_credit;
      }
      if (credLookup?.data && typeof credLookup.data.quota_wallet === "number") {
        quotaWalletBalance = credLookup.data.quota_wallet;
      }
    } catch {
      // non-fatal
    }

    const unitsGranted = Math.max(0, Math.floor(Number(data.units_granted ?? 0)));

    if (!isWalletTopup && creditGranted > 0) {
      let accountEmail = "";
      try {
        const { data: userLookup } = await admin.auth.admin.getUserById(userId);
        accountEmail = String(userLookup?.user?.email || "").trim();
      } catch {
        accountEmail = "";
      }
      await notifyCoinsReceived(admin, {
        userId,
        toEmail: accountEmail || supporterEmail || null,
        coins: creditGranted,
        source: "SociaBuzz Pass Activation",
        reference: externalId,
        note: `Your SociaBuzz payment (${currency} ${amount ?? ""}) activated your ${planLabel} with bonus Rewards.`.trim(),
        newBalance: walletBalance,
        paidUntil: data.paid_until ? String(data.paid_until) : null,
        planLabel,
        subjectOverride: `Your Openmi ${planLabel} is active (+${creditGranted} Rewards)!`,
      });
    } else {
      const resendKey = (Deno.env.get("RESEND_API_KEY") || "").trim();
      if (resendKey) {
        try {
          const { data: userLookup } = await admin.auth.admin.getUserById(userId);
          const toEmail = (userLookup?.user?.email || supporterEmail || "").trim();
          if (toEmail) {
            const fromEmail =
              (Deno.env.get("RECEIPT_FROM_EMAIL") || "Openmi Billing <billing@openmi.space>").trim();
            const paidUntilStr = !isWalletTopup && data.paid_until
              ? new Date(String(data.paid_until)).toUTCString().replace(/:\d\d GMT$/, " UTC")
              : "";
            const subject = isWalletTopup
              ? "Your Openmi PAYG top-up is credited!"
              : `Your Openmi ${planLabel} is now active!`;
            const textLines = isWalletTopup
              ? [
                  "Hi,",
                  "",
                  `Your SociaBuzz payment (${currency} ${amount ?? ""}, ref: ${externalId}) has been automatically verified and credited to your never-expiring PAYG quota balance!`,
                  unitsGranted > 0 ? `Units Added: +${unitsGranted.toLocaleString("en-US")} units` : "",
                  quotaWalletBalance !== null
                    ? `Current PAYG Balance: ${quotaWalletBalance.toLocaleString("en-US")} units`
                    : "",
                  "",
                  "View your balance anytime at https://www.openmi.space/pay",
                  "— Openmi Team",
                ]
              : [
                  "Hi,",
                  "",
                  `Your SociaBuzz payment (ref: ${externalId}) has been automatically verified and your ${planLabel} is now active!`,
                  unitsGranted > 0 ? `Bundle Added: +${unitsGranted.toLocaleString("en-US")} units` : "",
                  paidUntilStr ? `Active until: ${paidUntilStr}` : "",
                  "",
                  "View your balance anytime at https://www.openmi.space/pay",
                  "— Openmi Team",
                ];
            await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${resendKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                from: fromEmail,
                to: [toEmail],
                subject,
                text: textLines.filter(Boolean).join("\n"),
              }),
            });
          }
        } catch (mailErr) {
          console.warn("Resend auto-approve email failed (non-fatal):", mailErr);
        }
      }
    }

    if (!isWalletTopup) {
      await notifySettledReferralCoins(admin, userId);
    }
  }

  return jsonResponse({ ok: true, result: data }, 200);
});
