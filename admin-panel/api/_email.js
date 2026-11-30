// Non-fatal Resend transactional email helper for admin-panel actions.
import { supabaseFetch } from "./_supabase.js";

const DEFAULT_FROM = "Openmi Billing <billing@openmi.space>";

function fmtDateUtc(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toUTCString().replace(/:\d\d GMT$/, " UTC");
  } catch {
    return String(iso);
  }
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

export async function sendUserEmail({ to, subject, text }) {
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  const recipient = String(to || "").trim();
  if (!apiKey || !recipient) return { skipped: true };

  const from = String(process.env.RECEIPT_FROM_EMAIL || DEFAULT_FROM).trim() || DEFAULT_FROM;
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: [recipient], subject, text }),
    });
    return { ok: resp.ok, status: resp.status };
  } catch (err) {
    console.warn("Resend email failed (non-fatal):", err?.message || err);
    return { ok: false };
  }
}

export async function notifyPaymentReview({ userId, decision, planId, reference, paidUntil, creditGranted, decisionNote }) {
  const email = await getUserEmailById(userId);
  if (!email) return;

  const planLabel = planId === "pass-30" ? "30-day Paid Pass" : planId === "pass-15" ? "15-day Paid Pass" : planId;
  const noteLine = decisionNote ? `\nOperator note: ${decisionNote}` : "";

  if (decision === "approved") {
    await sendUserEmail({
      to: email,
      subject: `Your Openmi ${planLabel} is now active!`,
      text: [
        `Hi,`,
        ``,
        `Your payment (ref: ${reference}) has been approved and your ${planLabel} is now active!`,
        paidUntil ? `Active until: ${fmtDateUtc(paidUntil)}` : "",
        creditGranted ? `Bonus wallet coins added: +${creditGranted}` : "",
        noteLine.trim(),
        ``,
        `View your balance anytime at https://www.openmi.space/pay`,
        `— Openmi Team`,
      ]
        .filter(Boolean)
        .join("\n"),
    });
  } else if (decision === "converted") {
    await sendUserEmail({
      to: email,
      subject: `Your Openmi payment was converted to +${creditGranted || 0} Wallet Coins`,
      text: [
        `Hi,`,
        ``,
        `Your payment (ref: ${reference}) has been credited as +${creditGranted || 0} Wallet Coins on your Openmi account.`,
        noteLine.trim(),
        ``,
        `View your balance anytime at https://www.openmi.space/pay`,
        `— Openmi Team`,
      ]
        .filter(Boolean)
        .join("\n"),
    });
  } else if (decision === "rejected") {
    await sendUserEmail({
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
  if (!email) return;

  await sendUserEmail({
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
