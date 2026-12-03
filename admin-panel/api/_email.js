// Non-fatal Resend transactional email helper for admin-panel actions.
// Coin notification emails share the per-user 5/day UTC cap in Postgres
// (`claim_coin_email_slot` / `release_coin_email_slot`) with Supabase Edge Functions.
import { supabaseFetch } from "./_supabase.js";

const DEFAULT_FROM = "Openmi Billing <billing@openmi.space>";
export const COIN_EMAIL_DAILY_LIMIT = 5;

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtDateUtc(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toUTCString().replace(/:\d\d GMT$/, " UTC");
  } catch {
    return String(iso);
  }
}

function pluralCoins(n) {
  return n === 1 ? "Wallet Coin" : "Wallet Coins";
}

export async function getUserEmailById(userId) {
  if (!userId) return "";
  try {
    const user = await supabaseFetch(`/auth/v1/admin/users/${encodeURIComponent(userId)}`);
    return String(user?.email || "").trim();
  } catch {
    return "";
  }
}

async function getUserWalletBalance(userId) {
  if (!userId) return null;
  try {
    const rows = await supabaseFetch(
      `/rest/v1/user_credits?user_id=eq.${encodeURIComponent(userId)}&select=wallet_credit`,
    );
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (row && typeof row.wallet_credit === "number") {
      return row.wallet_credit;
    }
    return null;
  } catch {
    return null;
  }
}

export async function sendUserEmail({ to, subject, text, html }) {
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  const recipient = String(to || "").trim();
  if (!apiKey) {
    console.warn("Resend email skipped: RESEND_API_KEY is not set in admin-panel env");
    return { ok: false, skipped: true, error: "RESEND_API_KEY not configured on admin-panel" };
  }
  if (!recipient) {
    return { ok: false, skipped: true, error: "User has no email address" };
  }

  const from = String(process.env.RECEIPT_FROM_EMAIL || DEFAULT_FROM).trim() || DEFAULT_FROM;
  const payload = { from, to: [recipient], subject, text };
  if (html) payload.html = html;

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
        // ignore JSON parse failure
      }
      console.warn(`Resend email rejected (${resp.status}) to ${recipient}:`, detail);
      return { ok: false, status: resp.status, error: detail };
    }
    return { ok: true, status: resp.status };
  } catch (err) {
    const msg = err?.message || String(err);
    console.warn("Resend email failed (non-fatal):", msg);
    return { ok: false, error: msg };
  }
}

export function buildCoinReceivedEmail({
  coins,
  source,
  reference,
  note,
  newBalance,
  paidUntil,
  planLabel,
  occurredAt,
  subjectOverride,
  headlineOverride,
  sentCount,
  dailyLimit = COIN_EMAIL_DAILY_LIMIT,
}) {
  const amt = Math.max(0, Math.floor(Number(coins) || 0));
  const coinWord = pluralCoins(amt);
  const src = String(source || "Rewards").trim();
  const ref = String(reference || "").trim();
  const detailNote = String(note || "").trim();
  const plan = String(planLabel || "").trim();
  const paidUntilStr = paidUntil ? fmtDateUtc(paidUntil) : "";
  const timestampStr = fmtDateUtc(occurredAt || new Date().toISOString());
  const hasBalance =
    newBalance !== undefined && newBalance !== null && Number.isFinite(Number(newBalance));
  const balanceNum = hasBalance ? Math.max(0, Math.floor(Number(newBalance))) : null;
  const cap = Math.max(1, Math.floor(Number(dailyLimit) || COIN_EMAIL_DAILY_LIMIT));
  const hitCapToday = typeof sentCount === "number" && sentCount >= cap;

  const subject =
    (subjectOverride && String(subjectOverride).trim()) ||
    `+${amt} ${coinWord} added to your Openmi account`;
  const headline =
    (headlineOverride && String(headlineOverride).trim()) ||
    `You received +${amt} ${coinWord}!`;

  const textLines = [
    "Hi,",
    "",
    headline,
    "",
    `Coins Added: +${amt} ${coinWord}`,
    balanceNum !== null ? `New Wallet Balance: ${balanceNum} ${pluralCoins(balanceNum)}` : "",
    `Source: ${src}`,
    plan ? `Plan: ${plan}` : "",
    paidUntilStr ? `Paid Pass Active Until: ${paidUntilStr}` : "",
    ref ? `Reference / Code: ${ref}` : "",
    detailNote ? `Details: ${detailNote}` : "",
    `Date: ${timestampStr}`,
    "",
    "You can convert Wallet Coins into PAYG quota units or Paid Passes anytime at:",
    "https://www.openmi.space/pay",
  ];
  if (hitCapToday) {
    textLines.push(
      "",
      `Note: You have reached today's limit of ${cap} coin notification emails (UTC). Future coins received today will still be credited automatically, and email notifications will resume tomorrow.`,
    );
  }
  textLines.push(
    "",
    "Need help? Visit https://www.openmi.space/support or email support@openmi.space.",
    "— The Openmi Team",
  );
  const text = textLines.filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== "")).join("\n");

  const detailRows = [["Coins Added", `+${amt} ${coinWord}`]];
  if (balanceNum !== null) {
    detailRows.push(["New Wallet Balance", `${balanceNum} ${pluralCoins(balanceNum)}`]);
  }
  detailRows.push(["Source", src]);
  if (plan) detailRows.push(["Plan", plan]);
  if (paidUntilStr) detailRows.push(["Paid Pass Active Until", paidUntilStr]);
  if (ref) detailRows.push(["Reference / Code", ref]);
  if (detailNote) detailRows.push(["Details", detailNote]);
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
         <strong>Daily email limit reached (${cap}/${cap}):</strong> You won't receive additional coin notification emails for the rest of today (UTC). All coins will still be credited to your wallet automatically, and email alerts resume tomorrow.
       </div>`
    : "";

  const html = `
  <div style="background:#f5f5f7;padding:28px 14px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;color:#141417;line-height:1.6;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e7e7ec;border-radius:16px;overflow:hidden;box-shadow:0 6px 24px rgba(20,20,23,0.06);">
      <div style="background:#141417;padding:22px 24px;">
        <div style="display:inline-block;background:#232329;color:#FFB5D8;font-weight:700;padding:5px 11px;border-radius:8px;font-size:13px;letter-spacing:0.2px;margin-bottom:14px;">Openmi</div>
        <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.9px;color:#a1a1aa;margin-bottom:4px;">Wallet Coins Received</div>
        <div style="font-size:28px;font-weight:800;color:#FFB5D8;line-height:1.2;">+${amt} ${escapeHtml(coinWord)}</div>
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

export async function notifyCoinsReceived({
  userId,
  toEmail,
  coins,
  source,
  reference,
  note,
  newBalance,
  paidUntil,
  planLabel,
  occurredAt,
  subjectOverride,
  headlineOverride,
  dailyLimit = COIN_EMAIL_DAILY_LIMIT,
}) {
  const amt = Math.floor(Number(coins) || 0);
  if (amt <= 0 || !userId) {
    return { ok: false, skipped: true, error: "No coins to notify" };
  }

  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  if (!apiKey) {
    console.warn("Resend coin email skipped: RESEND_API_KEY is not set in admin-panel env");
    return { ok: false, skipped: true, error: "RESEND_API_KEY not configured on admin-panel" };
  }

  const recipient = String(toEmail || "").trim() || (await getUserEmailById(userId));
  if (!recipient) {
    return { ok: false, skipped: true, error: "User email not found" };
  }

  const cap = Math.max(1, Math.floor(Number(dailyLimit) || COIN_EMAIL_DAILY_LIMIT));
  let slot;
  try {
    slot = await supabaseFetch("/rest/v1/rpc/claim_coin_email_slot", {
      method: "POST",
      body: JSON.stringify({ p_user_id: userId, p_daily_limit: cap }),
    });
  } catch (err) {
    console.warn("claim_coin_email_slot failed (non-fatal):", err?.message || err);
    return { ok: false, skipped: true, error: err?.message || "Slot check failed" };
  }

  const allowed = Boolean(slot?.allowed);
  const sentCount = Number(slot?.sent_count ?? 0);
  const remaining = Number(slot?.remaining ?? 0);
  const dayUtc = String(slot?.day_utc ?? "");

  if (!allowed) {
    console.info(
      `Coin email suppressed for user ${userId}: daily limit (${sentCount}/${cap}) reached for ${dayUtc}`,
    );
    return {
      ok: false,
      skipped: true,
      rate_limited: true,
      sent_count: sentCount,
      daily_limit: cap,
      remaining: 0,
      day_utc: dayUtc,
    };
  }

  let resolvedBalance = newBalance;
  if (resolvedBalance === undefined || resolvedBalance === null) {
    resolvedBalance = await getUserWalletBalance(userId);
  }

  const { subject, text, html } = buildCoinReceivedEmail({
    coins: amt,
    source,
    reference,
    note,
    newBalance: resolvedBalance,
    paidUntil,
    planLabel,
    occurredAt,
    subjectOverride,
    headlineOverride,
    sentCount,
    dailyLimit: cap,
  });

  const sendRes = await sendUserEmail({ to: recipient, subject, text, html });
  if (!sendRes.ok) {
    try {
      await supabaseFetch("/rest/v1/rpc/release_coin_email_slot", {
        method: "POST",
        body: JSON.stringify({ p_user_id: userId, p_day_utc: dayUtc || null }),
      });
    } catch {
      // non-fatal
    }
    return sendRes;
  }

  return {
    ...sendRes,
    sent_count: sentCount,
    daily_limit: cap,
    remaining,
    day_utc: dayUtc,
  };
}

export async function notifySettledReferralCoins(inviteeUserId) {
  if (!inviteeUserId) return;
  try {
    const data = await supabaseFetch("/rest/v1/rpc/claim_referral_coin_notifications", {
      method: "POST",
      body: JSON.stringify({ p_invitee_id: inviteeUserId }),
    });
    if (!data || !data.found) return;

    const code = String(data.code || "").trim();
    const inviterId = String(data.inviter_id || "").trim();
    const inviterCoins = Math.floor(Number(data.inviter_coins) || 0);
    const inviterBalance = Number(data.inviter_wallet_balance);
    const inviteeId = String(data.invitee_id || "").trim();
    const inviteeCoins = Math.floor(Number(data.invitee_coins) || 0);
    const inviteeBalance = Number(data.invitee_wallet_balance);
    const rewardedAt = data.rewarded_at ? String(data.rewarded_at) : new Date().toISOString();

    const tasks = [];
    if (inviterId && inviterCoins > 0) {
      tasks.push(
        notifyCoinsReceived({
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
        notifyCoinsReceived({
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
    console.warn("notifySettledReferralCoins failed (non-fatal):", err?.message || err);
  }
}

export async function notifyPaymentReview({
  userId,
  decision,
  planId,
  reference,
  paidUntil,
  creditGranted,
  unitsGranted,
  decisionNote,
}) {
  const planLabel =
    planId === "ultra-30"
      ? "Ultra 30-day Pass"
      : planId === "pass-30"
        ? "30-day Paid Pass"
        : planId === "pass-15"
          ? "15-day Paid Pass"
          : planId === "wallet-topup"
            ? "PAYG Quota Top-Up"
            : planId;

  const coins = Math.max(0, Math.floor(Number(creditGranted) || 0));
  const units = Math.max(0, Math.floor(Number(unitsGranted) || 0));
  const isPaygTopup = decision === "converted" || planId === "wallet-topup";

  if (!isPaygTopup && decision === "approved" && coins > 0) {
    return await notifyCoinsReceived({
      userId,
      coins,
      source: "Payment Approval Bonus",
      reference,
      note: decisionNote
        ? `Operator note: ${decisionNote}`
        : `Your payment (${reference}) has been approved and your ${planLabel} is now active!`,
      paidUntil,
      planLabel,
      subjectOverride: `Your Openmi ${planLabel} is now active (+${coins} ${pluralCoins(coins)})!`,
      headlineOverride: `Your ${planLabel} is active with +${coins} bonus ${pluralCoins(coins)}!`,
    });
  }

  const email = await getUserEmailById(userId);
  if (!email) return;

  const noteLine = decisionNote ? `Operator note: ${decisionNote}` : "";

  if (isPaygTopup && (decision === "converted" || decision === "approved")) {
    return await sendUserEmail({
      to: email,
      subject:
        decision === "converted"
          ? "Your Openmi payment was converted to PAYG quota units!"
          : "Your Openmi PAYG top-up is approved!",
      text: [
        `Hi,`,
        ``,
        decision === "converted"
          ? `Your payment (ref: ${reference}) has been converted into never-expiring PAYG quota units.`
          : `Your PAYG top-up (ref: ${reference}) has been approved and credited to your account.`,
        units > 0 ? `Units Added: +${units.toLocaleString("en-US")} units` : "",
        noteLine,
        ``,
        `View your balance anytime at https://www.openmi.space/pay`,
        `— Openmi Team`,
      ]
        .filter(Boolean)
        .join("\n"),
    });
  }

  if (decision === "approved") {
    return await sendUserEmail({
      to: email,
      subject: `Your Openmi ${planLabel} is now active!`,
      text: [
        `Hi,`,
        ``,
        `Your payment (ref: ${reference}) has been approved and your ${planLabel} is now active!`,
        units > 0 ? `Bundle Added: +${units.toLocaleString("en-US")} units` : "",
        paidUntil ? `Active until: ${fmtDateUtc(paidUntil)}` : "",
        noteLine,
        ``,
        `View your balance anytime at https://www.openmi.space/pay`,
        `— Openmi Team`,
      ]
        .filter(Boolean)
        .join("\n"),
    });
  } else if (decision === "rejected") {
    return await sendUserEmail({
      to: email,
      subject: `Update on your Openmi payment receipt (${reference})`,
      text: [
        `Hi,`,
        ``,
        `Unfortunately, your payment receipt (ref: ${reference}) could not be approved.`,
        noteLine.trim(),
        ``,
        `If you believe this was a mistake, please re-submit your receipt at https://www.openmi.space/pay or contact us at https://www.openmi.space/support.`,
        `— Openmi Team`,
      ]
        .filter(Boolean)
        .join("\n"),
    });
  }
}

export async function notifyPlanGranted({ userId, paidUntil, label }) {
  const email = await getUserEmailById(userId);
  if (!email) return { ok: false, skipped: true, error: "User email not found" };

  return await sendUserEmail({
    to: email,
    subject: "Your Openmi Paid Pass has been activated!",
    text: [
      `Hi,`,
      ``,
      `A Paid Pass (${label || "Paid Pass"}) has been granted to your Openmi account!`,
      paidUntil ? `Active until: ${fmtDateUtc(paidUntil)}` : "",
      ``,
      `View your balance anytime at https://www.openmi.space/pay`,
      `— Openmi Team`,
    ]
      .filter(Boolean)
      .join("\n"),
  });
}

export async function notifyWalletGranted({ userId, delta, note, newBalance, reference }) {
  return await notifyCoinsReceived({
    userId,
    coins: delta,
    source: "Admin Grant",
    reference: reference || null,
    note: note || "Wallet Coins granted by Openmi team.",
    newBalance: newBalance !== undefined ? newBalance : null,
  });
}
