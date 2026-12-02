// Shared Resend helper for Openmi Coin-received notification emails.
// Enforces a per-user daily cap (default 5 coin emails per UTC day) in Postgres
// via `claim_coin_email_slot` / `release_coin_email_slot`.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export const COIN_EMAIL_DAILY_LIMIT = 5;
const DEFAULT_FROM = "Openmi Billing <billing@openmi.space>";

export interface CoinEmailPayload {
  userId: string;
  toEmail?: string | null;
  coins: number;
  source: string;
  reference?: string | null;
  note?: string | null;
  newBalance?: number | null;
  paidUntil?: string | null;
  planLabel?: string | null;
  occurredAt?: string | null;
  subjectOverride?: string | null;
  headlineOverride?: string | null;
  dailyLimit?: number;
}

export interface CoinEmailResult {
  ok: boolean;
  skipped?: boolean;
  rate_limited?: boolean;
  status?: number;
  error?: string;
  sent_count?: number;
  daily_limit?: number;
  remaining?: number;
  day_utc?: string;
}

function escapeHtml(raw: string): string {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtDateUtc(iso?: string | null): string {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return String(iso ?? "");
  return d.toUTCString().replace(/:\d\d GMT$/, " UTC");
}

function pluralCoins(n: number): string {
  return n === 1 ? "Wallet Coin" : "Wallet Coins";
}

export function buildCoinReceivedEmail(params: {
  coins: number;
  source: string;
  reference?: string | null;
  note?: string | null;
  newBalance?: number | null;
  paidUntil?: string | null;
  planLabel?: string | null;
  occurredAt?: string | null;
  subjectOverride?: string | null;
  headlineOverride?: string | null;
  sentCount?: number;
  dailyLimit?: number;
}): { subject: string; text: string; html: string } {
  const coins = Math.max(0, Math.floor(Number(params.coins) || 0));
  const coinWord = pluralCoins(coins);
  const source = String(params.source || "Wallet Credit").trim();
  const reference = String(params.reference || "").trim();
  const note = String(params.note || "").trim();
  const planLabel = String(params.planLabel || "").trim();
  const paidUntilStr = params.paidUntil ? fmtDateUtc(params.paidUntil) : "";
  const timestampStr = fmtDateUtc(params.occurredAt || new Date().toISOString());
  const hasBalance =
    params.newBalance !== undefined &&
    params.newBalance !== null &&
    Number.isFinite(Number(params.newBalance));
  const balanceNum = hasBalance ? Math.max(0, Math.floor(Number(params.newBalance))) : null;
  const dailyLimit = Math.max(1, Math.floor(Number(params.dailyLimit ?? COIN_EMAIL_DAILY_LIMIT)));
  const hitCapToday =
    typeof params.sentCount === "number" && params.sentCount >= dailyLimit;

  const subject =
    (params.subjectOverride && params.subjectOverride.trim()) ||
    `+${coins} ${coinWord} added to your Openmi account`;
  const headline =
    (params.headlineOverride && params.headlineOverride.trim()) ||
    `You received +${coins} ${coinWord}!`;

  // Plain-text fallback with full details
  const textLines: string[] = [
    "Hi,",
    "",
    headline,
    "",
    `Coins Added: +${coins} ${coinWord}`,
    balanceNum !== null ? `New Wallet Balance: ${balanceNum} ${pluralCoins(balanceNum)}` : "",
    `Source: ${source}`,
    planLabel ? `Plan: ${planLabel}` : "",
    paidUntilStr ? `Paid Pass Active Until: ${paidUntilStr}` : "",
    reference ? `Reference / Code: ${reference}` : "",
    note ? `Details: ${note}` : "",
    `Date: ${timestampStr}`,
    "",
    "You can convert Wallet Coins into PAYG quota units or Paid Passes anytime at:",
    "https://www.openmi.space/pay",
  ];
  if (hitCapToday) {
    textLines.push(
      "",
      `Note: You have reached today's limit of ${dailyLimit} coin notification emails (UTC). Future coins received today will still be credited automatically, and email notifications will resume tomorrow.`,
    );
  }
  textLines.push(
    "",
    "Need help? Visit https://www.openmi.space/support or email support@openmi.space.",
    "— The Openmi Team",
  );
  const text = textLines.filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== "")).join("\n");

  // Styled HTML rows
  const detailRows: Array<[string, string]> = [
    ["Coins Added", `+${coins} ${coinWord}`],
  ];
  if (balanceNum !== null) {
    detailRows.push(["New Wallet Balance", `${balanceNum} ${pluralCoins(balanceNum)}`]);
  }
  detailRows.push(["Source", source]);
  if (planLabel) detailRows.push(["Plan", planLabel]);
  if (paidUntilStr) detailRows.push(["Paid Pass Active Until", paidUntilStr]);
  if (reference) detailRows.push(["Reference / Code", reference]);
  if (note) detailRows.push(["Details", note]);
  detailRows.push(["Date (UTC)", timestampStr]);

  const rowsHtml = detailRows
    .map(
      ([label, val], idx) => `
        <tr>
          <td style="padding:10px 14px;font-size:13px;color:#6e6e77;border-top:${idx === 0 ? "none" : "1px solid #ececf0"};white-space:nowrap;vertical-align:top;">${escapeHtml(label)}</td>
          <td style="padding:10px 14px;font-size:13.5px;color:#141417;font-weight:${idx < 2 ? "600" : "500"};border-top:${idx === 0 ? "none" : "1px solid #ececf0"};text-align:right;word-break:break-word;">${escapeHtml(val)}</td>
        </tr>`,
    )
    .join("");

  const capNoticeHtml = hitCapToday
    ? `<div style="margin:18px 0 0;padding:12px 14px;background:#f8f8fa;border:1px solid #e6e6ec;border-radius:10px;font-size:12.5px;color:#52525b;line-height:1.5;">
         <strong>Daily email limit reached (${dailyLimit}/${dailyLimit}):</strong> You won't receive additional coin notification emails for the rest of today (UTC). All coins will still be credited to your wallet automatically, and email alerts resume tomorrow.
       </div>`
    : "";

  const html = `
  <div style="background:#f5f5f7;padding:28px 14px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;color:#141417;line-height:1.6;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e7e7ec;border-radius:16px;overflow:hidden;box-shadow:0 6px 24px rgba(20,20,23,0.06);">
      <div style="background:#141417;padding:22px 24px;">
        <div style="display:inline-block;background:#232329;color:#FFB5D8;font-weight:700;padding:5px 11px;border-radius:8px;font-size:13px;letter-spacing:0.2px;margin-bottom:14px;">Openmi</div>
        <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.9px;color:#a1a1aa;margin-bottom:4px;">Wallet Coins Received</div>
        <div style="font-size:28px;font-weight:800;color:#FFB5D8;line-height:1.2;">+${coins} ${escapeHtml(coinWord)}</div>
        <div style="font-size:14px;color:#e4e4e7;margin-top:6px;">${escapeHtml(headline)}</div>
      </div>

      <div style="padding:22px 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#fafafa;border:1px solid #ececf0;border-radius:12px;overflow:hidden;">
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>

        <p style="margin:18px 0 18px;font-size:13.5px;color:#4a4a52;">
          Your Wallet Coins are ready to use right away. Convert them into PAYG quota units or activate a Paid Pass anytime from your billing dashboard.
        </p>

        <div style="margin:0 0 8px;">
          <a href="https://www.openmi.space/pay" style="display:inline-block;background:#FFB5D8;color:#141417;text-decoration:none;font-weight:700;font-size:14px;padding:11px 20px;border-radius:10px;">View Wallet &amp; Balance &rarr;</a>
        </div>

        ${capNoticeHtml}

        <hr style="border:none;border-top:1px solid #ececf0;margin:22px 0 16px;" />
        <p style="margin:0;font-size:12px;color:#6e6e77;">
          Questions about your balance? Contact <a href="mailto:support@openmi.space" style="color:#9d174d;text-decoration:none;font-weight:600;">support@openmi.space</a> or visit <a href="https://www.openmi.space/support" style="color:#9d174d;text-decoration:none;font-weight:600;">openmi.space/support</a>.
        </p>
      </div>
    </div>
  </div>`.trim();

  return { subject, text, html };
}

export async function notifyCoinsReceived(
  admin: SupabaseClient,
  payload: CoinEmailPayload,
): Promise<CoinEmailResult> {
  const coins = Math.floor(Number(payload.coins) || 0);
  if (coins <= 0 || !payload.userId) {
    return { ok: false, skipped: true, error: "No coins to notify" };
  }

  const apiKey = (Deno.env.get("RESEND_API_KEY") || "").trim();
  if (!apiKey) {
    console.warn("Coin email skipped: RESEND_API_KEY is not configured");
    return { ok: false, skipped: true, error: "RESEND_API_KEY not configured" };
  }

  // Resolve recipient email if not provided
  let recipient = String(payload.toEmail || "").trim();
  if (!recipient) {
    try {
      const { data: userLookup } = await admin.auth.admin.getUserById(payload.userId);
      recipient = String(userLookup?.user?.email || "").trim();
    } catch {
      recipient = "";
    }
  }
  if (!recipient) {
    return { ok: false, skipped: true, error: "User has no email address" };
  }

  // Atomically check & claim 1 of the user's 5 daily coin-email slots in Postgres
  const dailyLimit = Math.max(1, Math.floor(Number(payload.dailyLimit ?? COIN_EMAIL_DAILY_LIMIT)));
  const { data: slotData, error: slotErr } = await admin.rpc("claim_coin_email_slot", {
    p_user_id: payload.userId,
    p_daily_limit: dailyLimit,
  });

  if (slotErr) {
    console.warn("claim_coin_email_slot failed (non-fatal):", slotErr.message);
    return { ok: false, skipped: true, error: slotErr.message };
  }

  const slot = (slotData && typeof slotData === "object" ? slotData : {}) as Record<string, unknown>;
  const allowed = Boolean(slot.allowed);
  const sentCount = Number(slot.sent_count ?? 0);
  const remaining = Number(slot.remaining ?? 0);
  const dayUtc = String(slot.day_utc ?? "");

  if (!allowed) {
    console.info(
      `Coin email suppressed for user ${payload.userId}: daily limit (${sentCount}/${dailyLimit}) reached for ${dayUtc}`,
    );
    return {
      ok: false,
      skipped: true,
      rate_limited: true,
      sent_count: sentCount,
      daily_limit: dailyLimit,
      remaining: 0,
      day_utc: dayUtc,
    };
  }

  // Resolve current wallet balance if caller didn't pass it
  let newBalance = payload.newBalance;
  if (newBalance === undefined || newBalance === null) {
    try {
      const { data: credRow } = await admin
        .from("user_credits")
        .select("wallet_credit")
        .eq("user_id", payload.userId)
        .maybeSingle();
      if (credRow && typeof credRow.wallet_credit === "number") {
        newBalance = credRow.wallet_credit;
      }
    } catch {
      // non-fatal
    }
  }

  const { subject, text, html } = buildCoinReceivedEmail({
    coins,
    source: payload.source,
    reference: payload.reference,
    note: payload.note,
    newBalance,
    paidUntil: payload.paidUntil,
    planLabel: payload.planLabel,
    occurredAt: payload.occurredAt,
    subjectOverride: payload.subjectOverride,
    headlineOverride: payload.headlineOverride,
    sentCount,
    dailyLimit,
  });

  const from = (Deno.env.get("RECEIPT_FROM_EMAIL") || DEFAULT_FROM).trim() || DEFAULT_FROM;

  const releaseSlot = async () => {
    try {
      await admin.rpc("release_coin_email_slot", {
        p_user_id: payload.userId,
        p_day_utc: dayUtc || null,
      });
    } catch {
      // non-fatal
    }
  };

  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: [recipient], subject, text, html }),
    });

    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const errBody = await resp.json();
        detail = errBody?.message || errBody?.error || detail;
      } catch {
        // ignore JSON parse error
      }
      await releaseSlot();
      console.warn(`Resend coin email rejected (${resp.status}) to ${recipient}:`, detail);
      return { ok: false, status: resp.status, error: detail };
    }

    return {
      ok: true,
      status: resp.status,
      sent_count: sentCount,
      daily_limit: dailyLimit,
      remaining,
      day_utc: dayUtc,
    };
  } catch (err) {
    await releaseSlot();
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("Resend coin email failed (non-fatal):", msg);
    return { ok: false, error: msg };
  }
}

export async function notifySettledReferralCoins(
  admin: SupabaseClient,
  inviteeUserId: string,
): Promise<void> {
  if (!inviteeUserId) return;
  try {
    const { data, error } = await admin.rpc("claim_referral_coin_notifications", {
      p_invitee_id: inviteeUserId,
    });
    if (error || !data || !data.found) return;

    const code = String(data.code || "").trim();
    const inviterId = String(data.inviter_id || "").trim();
    const inviterCoins = Math.floor(Number(data.inviter_coins) || 0);
    const inviterBalance = Number(data.inviter_wallet_balance);
    const inviteeId = String(data.invitee_id || "").trim();
    const inviteeCoins = Math.floor(Number(data.invitee_coins) || 0);
    const inviteeBalance = Number(data.invitee_wallet_balance);
    const rewardedAt = data.rewarded_at ? String(data.rewarded_at) : new Date().toISOString();

    const tasks: Promise<unknown>[] = [];
    if (inviterId && inviterCoins > 0) {
      tasks.push(
        notifyCoinsReceived(admin, {
          userId: inviterId,
          coins: inviterCoins,
          source: "Referral Commission",
          reference: code || null,
          note: "Your invited friend upgraded to a Paid Pass!",
          newBalance: Number.isFinite(inviterBalance) ? inviterBalance : null,
          occurredAt: rewardedAt,
        }),
      );
    }
    if (inviteeId && inviteeCoins > 0) {
      tasks.push(
        notifyCoinsReceived(admin, {
          userId: inviteeId,
          coins: inviteeCoins,
          source: "Referral Welcome Bonus",
          reference: code || null,
          note: code
            ? `Welcome bonus for upgrading to a Paid Pass with invite code ${code}.`
            : "Welcome bonus for upgrading to a Paid Pass via referral.",
          newBalance: Number.isFinite(inviteeBalance) ? inviteeBalance : null,
          occurredAt: rewardedAt,
        }),
      );
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  } catch (err) {
    console.warn("notifySettledReferralCoins failed (non-fatal):", err);
  }
}
