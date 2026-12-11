// Non-fatal Resend transactional email helper for Supabase Edge Functions
// (payments & mobile-admin). Mirrors openmi-website/admin-panel/api/_email.js.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const DEFAULT_FROM = "Openmi Billing <billing@openmi.space>";

function fmtDateUtc(iso?: string | null): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toUTCString().replace(/:\d\d GMT$/, " UTC");
  } catch {
    return String(iso);
  }
}

function pluralCoins(n: number): string {
  return n === 1 ? "Wallet Coin" : "Wallet Coins";
}

export async function getUserEmailById(admin: SupabaseClient, userId: string): Promise<string> {
  if (!userId) return "";
  try {
    const { data } = await admin.auth.admin.getUserById(userId);
    return String(data?.user?.email ?? "").trim();
  } catch {
    return "";
  }
}

export async function sendUserEmail(params: {
  to: string;
  subject: string;
  text: string;
  html?: string;
}): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const apiKey = (Deno.env.get("RESEND_API_KEY") ?? "").trim();
  const recipient = (params.to || "").trim();
  if (!apiKey) {
    return { ok: false, skipped: true, error: "RESEND_API_KEY not configured" };
  }
  if (!recipient) {
    return { ok: false, skipped: true, error: "Recipient email missing" };
  }

  const from = (Deno.env.get("RECEIPT_FROM_EMAIL") ?? DEFAULT_FROM).trim() || DEFAULT_FROM;
  const payload: Record<string, unknown> = {
    from,
    to: [recipient],
    subject: params.subject,
    text: params.text,
  };
  if (params.html) payload.html = params.html;

  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const errBody = await resp.json();
        detail = errBody?.message || errBody?.error || detail;
      } catch {
        // ignore
      }
      console.warn(`[email] Resend rejected (${resp.status}) to ${recipient}:`, detail);
      return { ok: false, error: detail };
    }
    return { ok: true };
  } catch (err) {
    console.warn("[email] Resend send failed (non-fatal):", err);
    return { ok: false, error: String(err) };
  }
}

export async function notifyPaymentReview(
  admin: SupabaseClient,
  params: {
    userId: string;
    decision: string;
    planId: string;
    reference: string;
    paidUntil?: string | null;
    creditGranted?: number;
    unitsGranted?: number;
    decisionNote?: string;
  },
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const email = await getUserEmailById(admin, params.userId);
  if (!email) return { ok: false, skipped: true, error: "User email not found" };

  const planLabel =
    params.planId === "ultra-30"
      ? "Ultra 30-day Pass"
      : params.planId === "pass-30"
        ? "30-day Paid Pass"
        : params.planId === "pass-15"
          ? "15-day Paid Pass"
          : params.planId === "wallet-topup"
            ? "Quota Top-Up"
            : params.planId;

  const coins = Math.max(0, Math.floor(Number(params.creditGranted ?? 0)));
  const units = Math.max(0, Math.floor(Number(params.unitsGranted ?? 0)));
  const noteLine = params.decisionNote?.trim() ? `Operator note: ${params.decisionNote.trim()}` : "";
  const isQuotaTopup = params.decision === "converted" || params.planId === "wallet-topup";

  if (isQuotaTopup && (params.decision === "converted" || params.decision === "approved")) {
    return await sendUserEmail({
      to: email,
      subject:
        params.decision === "converted"
          ? "Your Openmi payment was converted to Wallet credits!"
          : "Your Openmi Quota top-up is approved!",
      text: [
        "Hi,",
        "",
        params.decision === "converted"
          ? `Your payment (ref: ${params.reference}) has been converted into Wallet credits.`
          : `Your Quota top-up (ref: ${params.reference}) has been approved and credited to your account.`,
        units > 0 ? `Tokens Added: +${units.toLocaleString("en-US")} tokens` : "",
        coins > 0 ? `Coins Added: +${coins} ${pluralCoins(coins)}` : "",
        noteLine,
        "",
        "View your balance anytime at https://www.openmi.space/pay",
        "— Openmi Team",
      ]
        .filter(Boolean)
        .join("\n"),
    });
  }

  if (params.decision === "approved") {
    return await sendUserEmail({
      to: email,
      subject:
        coins > 0
          ? `Your Openmi ${planLabel} is now active (+${coins} ${pluralCoins(coins)})!`
          : `Your Openmi ${planLabel} is now active!`,
      text: [
        "Hi,",
        "",
        `Your payment (ref: ${params.reference}) has been approved and your ${planLabel} is now active!`,
        units > 0 ? `Bundle Added: +${units.toLocaleString("en-US")} tokens` : "",
        coins > 0 ? `Bonus Coins: +${coins} ${pluralCoins(coins)}` : "",
        params.paidUntil ? `Active until: ${fmtDateUtc(params.paidUntil)}` : "",
        noteLine,
        "",
        "View your balance anytime at https://www.openmi.space/pay",
        "— Openmi Team",
      ]
        .filter(Boolean)
        .join("\n"),
    });
  }

  if (params.decision === "rejected") {
    return await sendUserEmail({
      to: email,
      subject: `Update on your Openmi payment receipt (${params.reference})`,
      text: [
        "Hi,",
        "",
        `Unfortunately, your payment receipt (ref: ${params.reference}) could not be approved.`,
        noteLine,
        "",
        "If you believe this was a mistake, please re-submit your receipt at https://www.openmi.space/receipt or contact us at https://www.openmi.space/support.",
        "— Openmi Team",
      ]
        .filter(Boolean)
        .join("\n"),
    });
  }

  return { ok: false, skipped: true };
}
