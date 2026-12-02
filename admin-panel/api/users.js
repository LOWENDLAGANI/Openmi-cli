import { readBody, requireAdminAuth, sendJson, supabaseFetch } from "./_supabase.js";
import { clearUserCooldown } from "./_upstash.js";
import { notifyPlanGranted, notifySettledReferralCoins, notifyWalletGranted } from "./_email.js";

function isCurrentlyBanned(user) {
  if (!user?.banned_until) return false;
  const ts = Date.parse(user.banned_until);
  return Number.isFinite(ts) && ts > Date.now();
}

async function fetchAllAuthUsers() {
  const all = [];
  const perPage = 200;
  for (let page = 1; page <= 50; page++) {
    const data = await supabaseFetch(`/auth/v1/admin/users?page=${page}&per_page=${perPage}`);
    const batch = Array.isArray(data?.users) ? data.users : [];
    all.push(...batch);
    if (batch.length < perPage) break;
  }
  return all;
}

export default async function handler(req, res) {
  try {
    if (!requireAdminAuth(req, res)) return;
    if (req.method === "GET") {
      const [rawUsers, creditRows] = await Promise.all([
        fetchAllAuthUsers(),
        supabaseFetch(
          "/rest/v1/user_credits?select=user_id,plan,balance,wallet_credit,daily_tokens_used,daily_quota_used,pass_quota_remaining,pass_quota_total,quota_wallet,total_tokens_used,paid_until,ultra_until,has_paid,active_model,pass_expires_at,updated_at",
        ),
      ]);

      const creditMap = new Map();
      if (Array.isArray(creditRows)) {
        for (const row of creditRows) {
          creditMap.set(row.user_id, row);
        }
      }

      const nowMs = Date.now();
      const users = rawUsers.map((u) => {
        const c = creditMap.get(u.id);
        const paidUntil = c?.paid_until || null;
        const ultraUntil = c?.ultra_until || null;
        const isUltra = Boolean(ultraUntil && Date.parse(ultraUntil) > nowMs);
        const isPaid = isUltra || Boolean(paidUntil && Date.parse(paidUntil) > nowMs);
        const passActive = Boolean(c?.active_model && c?.pass_expires_at && Date.parse(c.pass_expires_at) > nowMs);
        return {
          id: u.id,
          email: u.email || "(no email)",
          created_at: u.created_at || null,
          last_sign_in_at: u.last_sign_in_at || null,
          banned: isCurrentlyBanned(u),
          plan: isUltra ? "ultra" : isPaid ? "paid" : "free",
          is_ultra: isUltra,
          is_paid: isPaid,
          has_paid: Boolean(c?.has_paid),
          paid_until: paidUntil,
          ultra_until: ultraUntil,
          balance: c ? Number(c.balance) : null,
          wallet_credit: c ? Number(c.wallet_credit || 0) : 0,
          daily_tokens_used: c ? Number(c.daily_tokens_used || 0) : 0,
          daily_quota_used: c ? Number(c.daily_quota_used || 0) : 0,
          pass_quota_remaining: c ? Number(c.pass_quota_remaining || 0) : 0,
          pass_quota_total: c ? Number(c.pass_quota_total || 0) : 0,
          quota_wallet: c ? Number(c.quota_wallet || 0) : 0,
          total_tokens_used: c ? Number(c.total_tokens_used || 0) : 0,
          active_model: passActive ? c.active_model : null,
          pass_expires_at: passActive ? c.pass_expires_at : null,
          credits_updated_at: c ? c.updated_at : null,
        };
      });

      return sendJson(res, 200, { users, total: users.length });
    }

    if (req.method === "POST") {
      const body = await readBody(req);

      if (body.action === "create_user") {
        const email = String(body.email || "").trim();
        const password = String(body.password || "");
        if (!email || !password || password.length < 6) {
          return sendJson(res, 400, {
            error: "Valid email and password (at least 6 characters) are required.",
          });
        }
        const created = await supabaseFetch("/auth/v1/admin/users", {
          method: "POST",
          body: JSON.stringify({
            email,
            password,
            email_confirm: true,
          }),
        });
        const newId = created?.id;
        if (newId) {
          const balance = Math.max(0, Math.floor(Number(body.balance) || 6));
          const rawPlan = String(body.plan || "free").trim().toLowerCase();
          const plan = rawPlan === "ultra" ? "ultra" : rawPlan === "paid" ? "paid" : "free";
          await supabaseFetch("/rest/v1/user_credits?on_conflict=user_id", {
            method: "POST",
            headers: { Prefer: "resolution=merge-duplicates" },
            body: JSON.stringify({
              user_id: newId,
              plan: "free",
              balance,
              wallet_credit: 0,
              updated_at: new Date().toISOString(),
            }),
          });
          if (plan === "paid" || plan === "ultra") {
            await supabaseFetch("/rest/v1/rpc/admin_set_pass", {
              method: "POST",
              body: JSON.stringify({
                p_user_id: newId,
                p_days: 30,
                p_note: plan === "ultra" ? "Created as Ultra" : "Created as Paid",
                p_actor: "admin-panel",
                p_tier: plan,
              }),
            });
          }
        }
        return sendJson(res, 200, { ok: true, id: newId, email });
      }

      const userId = String(body.user_id || "").trim();
      if (!userId) {
        return sendJson(res, 400, { error: "user_id is required" });
      }

      if (body.action === "delete_user") {
        await supabaseFetch(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
          method: "DELETE",
        });
        return sendJson(res, 200, { ok: true, user_id: userId, deleted: true });
      }

      if (body.action === "set_ban") {
        const banned = Boolean(body.banned);
        await supabaseFetch(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
          method: "PUT",
          body: JSON.stringify({ ban_duration: banned ? "876000h" : "none" }),
        });
        if (!banned) await clearUserCooldown(userId);
        return sendJson(res, 200, { ok: true, user_id: userId, banned });
      }

      if (body.action === "clear_cooldown") {
        await clearUserCooldown(userId);
        return sendJson(res, 200, { ok: true, user_id: userId, cleared: true });
      }

      if (body.action === "grant_wallet") {
        const delta = Math.floor(Number(body.delta) || 0);
        const note = String(body.note || "Admin wallet adjustment").trim();
        const result = await supabaseFetch("/rest/v1/rpc/admin_grant_credit", {
          method: "POST",
          body: JSON.stringify({
            p_user_id: userId,
            p_wallet_delta: delta,
            p_note: note,
            p_actor: "admin-panel",
          }),
        });
        let emailResult = null;
        if (delta > 0) {
          emailResult = await notifyWalletGranted({
            userId,
            delta,
            note,
            newBalance: result?.wallet_credit,
          });
        }
        return sendJson(res, 200, { ok: true, user_credits: result, email: emailResult });
      }

      if (body.action === "set_pass") {
        const tier = String(body.tier || "paid").trim().toLowerCase() === "ultra" ? "ultra" : "paid";
        const tierLabel = tier === "ultra" ? "Ultra" : "Paid";
        const unit = String(body.duration_unit || "days").trim().toLowerCase();
        const mode = String(body.mode || "add").trim().toLowerCase();
        const hasCustom = body.duration_value !== undefined || body.paid_until !== undefined || unit !== "days" || mode === "set";

        if (!hasCustom) {
          const days = Math.floor(Number(body.days) || 0);
          const result = await supabaseFetch("/rest/v1/rpc/admin_set_pass", {
            method: "POST",
            body: JSON.stringify({
              p_user_id: userId,
              p_days: days,
              p_note: String(body.note || "").trim(),
              p_actor: "admin-panel",
              p_tier: tier,
            }),
          });
          let emailResult = null;
          if (days > 0) {
            emailResult = await notifyPlanGranted({
              userId,
              paidUntil: (tier === "ultra" ? result?.ultra_until : result?.paid_until) || result?.paid_until || null,
              label: `+${days} days (${tierLabel})`,
            });
            await notifySettledReferralCoins(userId);
          }
          return sendJson(res, 200, { ok: true, tier, user_credits: result, email: emailResult });
        }

        // Custom duration (hours, days, weeks, months) or exact paid_until timestamp
        const rawVal = Number(body.duration_value ?? body.days ?? 0);
        if (!body.paid_until && (!Number.isFinite(rawVal) || rawVal <= 0)) {
          // Revoke pass
          const result = await supabaseFetch("/rest/v1/rpc/admin_set_pass", {
            method: "POST",
            body: JSON.stringify({
              p_user_id: userId,
              p_days: 0,
              p_note: String(body.note || "Pass revoked by admin").trim(),
              p_actor: "admin-panel",
              p_tier: tier,
            }),
          });
          return sendJson(res, 200, { ok: true, user_credits: result });
        }

        // Fetch current user_credits row to stack on active window when mode === "add"
        const existingRows = await supabaseFetch(
          `/rest/v1/user_credits?user_id=eq.${encodeURIComponent(userId)}&select=balance,wallet_credit,paid_until,ultra_until`,
        );
        const existing = Array.isArray(existingRows) && existingRows[0] ? existingRows[0] : null;
        const nowMs = Date.now();
        const existingUntilStr = tier === "ultra" ? existing?.ultra_until : existing?.paid_until;
        const currentUntilMs = existingUntilStr ? Date.parse(existingUntilStr) : 0;
        const baseMs = mode === "add" && Number.isFinite(currentUntilMs) && currentUntilMs > nowMs ? currentUntilMs : nowMs;

        let targetIso;
        let label;
        if (body.paid_until) {
          const parsed = Date.parse(String(body.paid_until));
          if (!Number.isFinite(parsed) || parsed <= nowMs) {
            return sendJson(res, 400, { error: "paid_until must be a valid future date/time" });
          }
          targetIso = new Date(parsed).toISOString();
          label = `until ${targetIso.slice(0, 16).replace("T", " ")} UTC`;
        } else {
          const unitMs =
            unit === "hours" ? 3600_000 :
            unit === "weeks" ? 7 * 86400_000 :
            unit === "months" ? 30 * 86400_000 :
            86400_000;
          targetIso = new Date(baseMs + Math.round(rawVal * unitMs)).toISOString();
          label = `${mode === "add" ? "+" : ""}${rawVal} ${unit}`;
        }

        const result = await supabaseFetch("/rest/v1/rpc/admin_set_pass", {
          method: "POST",
          body: JSON.stringify({
            p_user_id: userId,
            p_days: 0,
            p_paid_until: targetIso,
            p_note: String(body.note || `Admin granted ${tierLabel} pass (${label})`).trim(),
            p_actor: "admin-panel",
            p_tier: tier,
          }),
        });
        const emailResult = await notifyPlanGranted({
          userId,
          paidUntil: targetIso,
          label: `${label} (${tierLabel})`,
        });
        await notifySettledReferralCoins(userId);
        return sendJson(res, 200, { ok: true, tier, paid_until: targetIso, label, user_credits: result, email: emailResult });
      }

      if (body.action === "update_credits") {
        const balance = Number(body.balance);
        const wallet = body.wallet_credit !== undefined ? Number(body.wallet_credit) : undefined;
        if (!Number.isFinite(balance) || balance < 0) {
          return sendJson(res, 400, { error: "balance must be a non-negative number" });
        }
        const existingRows = await supabaseFetch(
          `/rest/v1/user_credits?user_id=eq.${encodeURIComponent(userId)}&select=balance,wallet_credit`,
        );
        const existing = Array.isArray(existingRows) && existingRows[0] ? existingRows[0] : null;
        const nextBalance = Math.floor(balance);
        const nextWallet =
          wallet !== undefined && Number.isFinite(wallet) && wallet >= 0
            ? Math.floor(wallet)
            : undefined;
        const payload = {
          user_id: userId,
          balance: nextBalance,
          updated_at: new Date().toISOString(),
        };
        if (nextWallet !== undefined) {
          payload.wallet_credit = nextWallet;
        }
        const row = await supabaseFetch("/rest/v1/user_credits?on_conflict=user_id", {
          method: "POST",
          headers: { Prefer: "return=representation,resolution=merge-duplicates" },
          body: JSON.stringify(payload),
        });
        const saved = Array.isArray(row) ? row[0] : row;
        const dailyDelta = nextBalance - Number(existing?.balance ?? 0);
        const walletDelta =
          nextWallet !== undefined ? nextWallet - Number(existing?.wallet_credit ?? 0) : 0;
        const editNote = String(body.note || "Admin direct credit edit").trim();
        if (dailyDelta !== 0 || walletDelta !== 0) {
          await supabaseFetch("/rest/v1/credit_ledger", {
            method: "POST",
            body: JSON.stringify({
              user_id: userId,
              kind: "admin_grant",
              daily_delta: dailyDelta,
              wallet_delta: walletDelta,
              reference: "admin-panel:update_credits",
              note: editNote,
            }),
          });
        }
        let emailResult = null;
        if (walletDelta > 0) {
          emailResult = await notifyWalletGranted({
            userId,
            delta: walletDelta,
            note: editNote,
            newBalance: saved?.wallet_credit,
            reference: "admin-panel:update_credits",
          });
        }
        return sendJson(res, 200, { ok: true, user_credits: saved, email: emailResult });
      }

      return sendJson(res, 400, { error: "Unknown action" });
    }

    return sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    return sendJson(res, err.status || 500, { error: err.message || "Internal server error" });
  }
}
