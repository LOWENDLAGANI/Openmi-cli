import { getSupabaseConfig, readBody, requireAdminAuth, sendJson, supabaseFetch } from "./_supabase.js";
import { notifyCoinsReceived, notifyPaymentReview, notifySettledReferralCoins } from "./_email.js";

async function signReceiptUrl(supabaseUrl, receiptPath, expiresIn = 600) {
  if (!receiptPath) return null;
  try {
    const encodedPath = receiptPath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const res = await supabaseFetch(`/storage/v1/object/sign/receipts/${encodedPath}`, {
      method: "POST",
      body: JSON.stringify({ expiresIn }),
    });
    const signed = res?.signedURL || res?.signedUrl;
    if (!signed) return null;
    if (/^https?:\/\//i.test(signed)) return signed;
    return `${supabaseUrl}/storage/v1${signed.startsWith("/") ? "" : "/"}${signed}`;
  } catch (_) {
    return null;
  }
}

export default async function handler(req, res) {
  try {
    if (!requireAdminAuth(req, res)) return;
    const { url: supabaseUrl } = getSupabaseConfig();

    if (req.method === "GET") {
      const fetchAllAuthUsers = async () => {
        const all = [];
        const perPage = 200;
        for (let page = 1; page <= 50; page++) {
          const data = await supabaseFetch(`/auth/v1/admin/users?page=${page}&per_page=${perPage}`).catch(() => ({ users: [] }));
          const batch = Array.isArray(data?.users) ? data.users : [];
          all.push(...batch);
          if (batch.length < perPage) break;
        }
        return all;
      };
      const [requests, allUsers, creditRows] = await Promise.all([
        supabaseFetch(
          "/rest/v1/payment_requests?select=*&order=created_at.desc&limit=60",
        ),
        fetchAllAuthUsers(),
        supabaseFetch(
          "/rest/v1/user_credits?select=user_id,plan,balance,wallet_credit,paid_until",
        ).catch(() => []),
      ]);

      const emailMap = new Map();
      for (const u of allUsers) {
        emailMap.set(u.id, u.email || "(no email)");
      }
      const creditMap = new Map();
      for (const c of Array.isArray(creditRows) ? creditRows : []) {
        creditMap.set(c.user_id, c);
      }

      const rawList = Array.isArray(requests) ? requests : [];
      // Sort pending requests first (oldest pending first), then decided newest first.
      const pending = rawList.filter((r) => r.status === "pending").reverse();
      const decided = rawList.filter((r) => r.status !== "pending");
      const ordered = [...pending, ...decided];

      const enriched = await Promise.all(
        ordered.map(async (r, idx) => {
          const c = creditMap.get(r.user_id);
          const receiptUrl =
            r.status === "pending" || idx < 20
              ? await signReceiptUrl(supabaseUrl, r.receipt_path, 600)
              : null;
          return {
            ...r,
            user_email: emailMap.get(r.user_id) || r.user_id,
            user_balance: c ? Number(c.balance) : 0,
            user_wallet_credit: c ? Number(c.wallet_credit || 0) : 0,
            user_paid_until: c?.paid_until || null,
            receipt_url: receiptUrl,
          };
        }),
      );

      return sendJson(res, 200, {
        pending_count: pending.length,
        requests: enriched,
      });
    }

    if (req.method === "POST") {
      const body = await readBody(req);
      if (body.action === "simulate_webhook") {
        const amountNum = Number(body.amount);
        if (!Number.isFinite(amountNum) || amountNum < 0) {
          return sendJson(res, 400, { error: "Valid non-negative amount is required" });
        }
        const currency = String(body.currency || "MYR").trim().toUpperCase() || "MYR";
        const supporterEmail = String(body.supporter_email || "").trim();
        const message = String(body.message || "").trim();
        const externalId =
          String(body.external_id || "").trim() ||
          `SIM-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
        const codeMatch = message.match(/\b(OM-[A-Z0-9]{6})\b/i);
        const intentCode = codeMatch ? codeMatch[1].toUpperCase() : null;

        const result = await supabaseFetch("/rest/v1/rpc/process_sociabuzz_webhook", {
          method: "POST",
          body: JSON.stringify({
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
          }),
        });

        if (result?.status === "auto_approved" && result?.user_id) {
          const isWalletTopup = result.plan_id === "wallet-topup";
          let creditGranted = 0;
          try {
            if (result.payment_request_id) {
              const reqRows = await supabaseFetch(
                `/rest/v1/payment_requests?id=eq.${encodeURIComponent(result.payment_request_id)}&select=credit_granted`,
              );
              const reqRow = Array.isArray(reqRows) ? reqRows[0] : reqRows;
              if (reqRow && typeof reqRow.credit_granted === "number") {
                creditGranted = Math.max(0, Math.floor(reqRow.credit_granted));
              }
            }
          } catch {
            // non-fatal
          }
          if (isWalletTopup || creditGranted > 0) {
            await notifyCoinsReceived({
              userId: String(result.user_id),
              coins: creditGranted,
              source: isWalletTopup ? "SociaBuzz Wallet Top-up" : "SociaBuzz Payment Bonus",
              reference: externalId,
              note: `Simulated SociaBuzz payment (${currency} ${amountNum}) verified.`,
              paidUntil: !isWalletTopup ? result.paid_until || null : null,
            });
          }
          if (!isWalletTopup) {
            await notifySettledReferralCoins(String(result.user_id));
          }
        }

        return sendJson(res, 200, { ok: true, external_id: externalId, result });
      }

      if (body.action !== "review") {
        return sendJson(res, 400, { error: "Unknown action" });
      }
      const id = String(body.id || "").trim();
      const decision = String(body.decision || "").trim();
      if (!id || !["approved", "rejected", "converted"].includes(decision)) {
        return sendJson(res, 400, { error: "id and decision (approved|rejected|converted) are required" });
      }

      const creditRaw = body.credit_granted;
      const credit =
        creditRaw !== undefined && creditRaw !== null && creditRaw !== ""
          ? Math.min(100000, Math.max(0, Math.floor(Number(creditRaw) || 0)))
          : null;

      const overridePlanRaw = String(body.override_plan_id || "").trim();
      const overridePlan =
        overridePlanRaw === "pass-15" || overridePlanRaw === "pass-30" ? overridePlanRaw : null;

      const result = await supabaseFetch("/rest/v1/rpc/review_payment_request", {
        method: "POST",
        body: JSON.stringify({
          p_id: id,
          p_decision: decision,
          p_note: String(body.decision_note || "").trim().slice(0, 500),
          p_credit: credit,
          p_decided_by: "admin-panel",
          p_override_plan_id: overridePlan,
        }),
      });

      const reqRow = result?.request;
      if (reqRow?.user_id) {
        await notifyPaymentReview({
          userId: reqRow.user_id,
          decision,
          planId: reqRow.plan_id,
          reference: reqRow.reference,
          paidUntil: result?.paid_until || null,
          creditGranted: result?.credit_granted || 0,
          decisionNote: reqRow.decision_note || "",
        });
        if (decision === "approved" && reqRow.plan_id !== "wallet-topup") {
          await notifySettledReferralCoins(reqRow.user_id);
        }
      }

      return sendJson(res, 200, { ok: true, result });
    }

    return sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    return sendJson(res, err.status || 500, { error: err.message || "Internal server error" });
  }
}
