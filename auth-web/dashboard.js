import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { mountTurnstile, getTurnstileToken, resetTurnstile } from "/turnstile.js";
import {
  initCurrency,
  getCurrencyState,
  formatFromMyr,
  mountCountrySelector,
} from "./currency.js";

const SUPABASE_URL = "https://umjlmqeghfrfpduhkits.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_5VfWWlMRio4X-dCfq8IZnw_oYPbh6db";
const CREDITS_ENDPOINT = `${SUPABASE_URL}/functions/v1/credits`;
const MODELS_ENDPOINT = `${SUPABASE_URL}/functions/v1/models`;
const REDEEM_ENDPOINT = `${SUPABASE_URL}/functions/v1/redeem`;
const REFERRALS_ENDPOINT = `${SUPABASE_URL}/functions/v1/referrals`;
const REF_STORAGE_KEY = "openmi_pending_ref_code";

// Preserve legacy `/?code=XXXX-XXXX` links by forwarding directly to `/verify`.
const initialParams = new URLSearchParams(window.location.search);
if (initialParams.get("code")) {
  window.location.replace(`/verify${window.location.search}`);
}
const initialRef = (initialParams.get("ref") || "").trim().toUpperCase();
if (initialRef) {
  try {
    localStorage.setItem(REF_STORAGE_KEY, initialRef);
  } catch (_) {}
}

const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});

const $ = (id) => document.getElementById(id);

let currentSession = null;
let currentCredits = null;
let loadedModels = [];

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtTokens(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.floor(v));
}

function fmtContext(n) {
  const v = Number(n) || 128000;
  return v >= 1000 ? `${Math.round(v / 1000)}k` : String(v);
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtCountdown(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const totalMins = Math.ceil(ms / 60000);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function setError(msg) {
  const el = $("global-error");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
}

function renderServiceStatus(aiEnabled) {
  const chip = $("service-status-chip");
  const label = $("service-status-label");
  if (!chip || !label) return;
  chip.classList.remove("is-online", "is-paused");
  if (aiEnabled === false) {
    chip.classList.add("is-paused");
    label.textContent = "AI Service: Paused";
  } else {
    chip.classList.add("is-online");
    label.textContent = "AI Service: Operational";
  }
}

function renderCredits(c) {
  currentCredits = c;
  const isUltra = Boolean(c.is_ultra);
  const isPaid = Boolean(c.is_paid);
  if (isPaid) {
    window.OpenmiAds?.hideAll();
  } else {
    window.OpenmiAds?.mountAll();
  }
  const wallet = Number(c.wallet_credit ?? 0);
  const hasPaid = Boolean(c.has_paid);
  const starterQuota = Number(c.free_starter_quota ?? 1_000_000);
  const quotaUsed = Number(c.daily_quota_used ?? 0);
  const quotaLimit = Number(c.daily_quota_limit ?? (isUltra ? 15_000_000 : isPaid ? 5_000_000 : 0));
  const passRemaining = Number(c.pass_quota_remaining ?? Math.max(0, quotaLimit - quotaUsed));
  const passTotal = Number(c.pass_quota_total ?? quotaLimit);
  const quotaWallet = Number(c.quota_wallet ?? 0);
  const debtUnits = Number(c.debt_units ?? 0);
  const coinUnits = Number(c.coin_quota_units ?? 250_000);

  renderServiceStatus(c.ai_enabled !== false);

  // Tier badges & CTA
  const tierText = isUltra ? "ULTRA" : isPaid ? "PAID" : (hasPaid && quotaWallet > 0) ? "QUOTA" : "FREE";
  const tierClass = isPaid || (hasPaid && quotaWallet > 0) ? "badge badge-paid" : "badge badge-free";
  $("sidebar-tier").textContent = tierText;
  $("sidebar-tier").className = tierClass;
  $("metric-tier-badge").textContent = tierText;
  $("metric-tier-badge").className = tierClass;
  $("btn-upgrade-cta").textContent = isPaid ? "Extend Pass" : "Top Up / Upgrade";

  const activeUntil = isUltra && c.ultra_until ? c.ultra_until : c.paid_until;
  const paidNote = isPaid && activeUntil
    ? `${isUltra ? "Ultra" : "Pass"} until ${fmtDate(activeUntil)}`
    : hasPaid && quotaWallet > 0
      ? `${fmtTokens(quotaWallet)} units · never expires`
      : quotaWallet > 0
        ? `Free starter · ${fmtTokens(quotaWallet)} units`
        : "Starter quota finished";
  $("sidebar-paid-until").textContent = paidNote;

  // Quota wallet & overage debt
  $("metric-quota-wallet").textContent = debtUnits > 0
    ? `-${fmtTokens(debtUnits)} units`
    : `${fmtTokens(quotaWallet)} units`;
  $("metric-reset-countdown").textContent = debtUnits > 0
    ? "Overage balance pending — top up or buy a pass to settle"
    : isPaid
      ? "Never-expiring Quota backup · covers overages automatically"
      : hasPaid
        ? "Never-expiring Quota · all models unlocked"
        : "One-time free starter · free models only";

  // Quota Remaining — accurate units (and real percentage only when a fixed cap exists)
  const tokBar = $("bar-daily-tokens");
  const tokTrack = tokBar?.parentElement;
  if (isPaid && passTotal > 0) {
    const poolLimit = Math.max(1, passTotal);
    const poolRemaining = Math.max(0, passRemaining);
    const remainingPct = Math.max(0, Math.min(100, Math.round((poolRemaining / poolLimit) * 100)));
    $("metric-daily-tokens").textContent = `${fmtTokens(poolRemaining)} / ${fmtTokens(poolLimit)}`;
    $("metric-token-pct").textContent = `${remainingPct}%`;
    if (tokTrack) tokTrack.style.display = "";
    tokBar.style.width = `${remainingPct}%`;
    tokBar.className = `progress-fill${remainingPct === 0 ? " is-danger" : remainingPct <= 20 ? " is-warn" : ""}`;
    $("metric-token-sub").textContent =
      poolRemaining === 0
        ? quotaWallet > 0
          ? "Pass bundle used — drawing seamlessly from Quota"
          : "Pass bundle exhausted — top up Quota or renew pass"
        : `${remainingPct}% remaining · valid until ${fmtDate(activeUntil)}`;
  } else if (!hasPaid) {
    const cap = Math.max(1, starterQuota);
    const rem = Math.max(0, quotaWallet);
    const remainingPct = Math.max(0, Math.min(100, Math.round((rem / cap) * 100)));
    $("metric-daily-tokens").textContent = `${fmtTokens(rem)} / ${fmtTokens(cap)}`;
    $("metric-token-pct").textContent = `${remainingPct}%`;
    if (tokTrack) tokTrack.style.display = "";
    tokBar.style.width = `${remainingPct}%`;
    tokBar.className = `progress-fill${rem === 0 ? " is-danger" : remainingPct <= 20 ? " is-warn" : ""}`;
    $("metric-token-sub").textContent =
      rem === 0
        ? "One-time free starter finished — top up Quota or grab a pass"
        : `${remainingPct}% of one-time free starter · free models only (no daily reset)`;
  } else {
    const hasBalance = quotaWallet > 0;
    $("metric-daily-tokens").textContent = hasBalance ? `${fmtTokens(quotaWallet)} units` : "0 units";
    $("metric-token-pct").textContent = debtUnits > 0 ? "Overdue" : hasBalance ? "Active" : "Empty";
    if (tokTrack) tokTrack.style.display = "none";
    tokBar.style.width = "0%";
    tokBar.className = `progress-fill${!hasBalance ? " is-danger" : ""}`;
    $("metric-token-sub").textContent =
      debtUnits > 0
        ? `Overage debt: ${fmtTokens(debtUnits)} units — top up or buy a pass to settle`
        : hasBalance
          ? "Quota active — billed directly from your never-expiring balance"
          : "Quota balance empty — top up or grab a pass to continue";
  }

  // Max turns & Rewards summary
  $("metric-max-steps").textContent = "Unlimited turns";
  if ($("metric-pass-duration")) {
    $("metric-pass-duration").textContent = "Per prompt";
  }
  $("metric-wallet-line").textContent = `Rewards: ${wallet} · ${paidNote}`;

  // Rewards -> Pass conversion panel
  const cost15 = Number(c.pass_15_coin_cost ?? 15);
  const cost30 = Number(c.pass_30_coin_cost ?? 29);
  const costUltra = Number(c.ultra_30_coin_cost ?? 89);
  const walletBadge = $("convert-wallet-badge");
  if (walletBadge) walletBadge.textContent = `${wallet} ${wallet === 1 ? "Reward" : "Rewards"}`;

  const updateConvertCard = (suffix, cost) => {
    const costEl = $(`convert-cost-${suffix}`);
    const barEl = $(`convert-bar-${suffix}`);
    const btnEl = $(`btn-convert-${suffix}`);
    const topupEl = $(`link-topup-${suffix}`);
    if (costEl) costEl.textContent = `${cost} Rewards`;
    const pct = cost > 0 ? Math.min(100, Math.round((wallet / cost) * 100)) : 100;
    if (barEl) barEl.style.width = `${pct}%`;
    const shortBy = Math.max(0, cost - wallet);
    if (shortBy === 0) {
      if (btnEl) btnEl.disabled = false;
      if (topupEl) topupEl.style.display = "none";
    } else {
      if (btnEl) btnEl.disabled = true;
      if (topupEl) topupEl.style.display = "";
    }
  };
  updateConvertCard("15", cost15);
  updateConvertCard("30", cost30);
  updateConvertCard("ultra", costUltra);

  // Quota status strip
  const desc = $("pass-status-desc");
  if (desc) {
    if (debtUnits > 0) {
      desc.textContent =
        `You have ${fmtTokens(debtUnits)} units of pending overage debt from your last turn. Your next top-up or pass purchase settles it automatically.`;
    } else if (hasPaid && quotaWallet > 0) {
      desc.textContent =
        `You have ${fmtTokens(quotaWallet)} never-expiring Quota units. They cover pass overages automatically and unlock all paid models.`;
    } else if (!hasPaid && quotaWallet > 0) {
      desc.textContent =
        `You have ${fmtTokens(quotaWallet)} / ${fmtTokens(starterQuota)} one-time free starter units remaining (free models only). Top up Quota or grab a pass anytime to unlock all models.`;
    } else {
      desc.textContent = "Top up on /pay for a never-expiring Quota balance or activate a Paid / Ultra pass.";
    }
  }

  renderModels();
}

function renderModels() {
  const tbody = $("models-tbody");
  const q = ($("model-search").value || "").trim().toLowerCase();
  const isPaid = Boolean(currentCredits?.is_paid) || (Boolean(currentCredits?.has_paid) && Number(currentCredits?.quota_wallet ?? 0) > 0);
  const aiOnline = currentCredits ? currentCredits.ai_enabled !== false : true;
  const activeModel = null;

  const list = loadedModels.filter((m) => {
    if (!q) return true;
    const hay = `${m.id} ${m.display_name || ""} ${m.label || ""} ${m.description || ""}`.toLowerCase();
    return hay.includes(q);
  });

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">No matching models.</td></tr>`;
    return;
  }

  tbody.innerHTML = list
    .map((m) => {
      const name = m.display_name || m.label || m.id;
      const mult = Number(m.token_multiplier ?? 1);
      let availHtml = "";
      if (!aiOnline) {
        availHtml = `<span class="badge badge-danger">Service Paused</span>`;
      } else if (activeModel && activeModel === m.id) {
        availHtml = `<span class="badge badge-paid">Active Pass</span>`;
      } else if (m.paid_only && !isPaid) {
        availHtml = `<span class="badge badge-warn">Paid Only</span> <a href="/pay" class="link-btn" style="margin-left:6px;">Unlock</a>`;
      } else {
        availHtml = `<span class="badge badge-paid">Available</span>`;
      }

      return `
        <tr>
          <td>
            <div class="model-name">${escapeHtml(name)}</div>
            <div class="model-id mono">${escapeHtml(m.id)}</div>
            ${m.description ? `<div class="model-desc">${escapeHtml(m.description)}</div>` : ""}
          </td>
          <td class="mono">${escapeHtml(fmtContext(m.context_window))}</td>
          <td class="mono">${mult}× tokens</td>
          <td>${availHtml}</td>
        </tr>
      `;
    })
    .join("");
}

async function loadModels() {
  try {
    const resp = await fetch(MODELS_ENDPOINT);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    loadedModels = Array.isArray(data) ? data : [];
    renderModels();
  } catch (err) {
    $("models-tbody").innerHTML = `<tr><td colspan="4" class="empty-cell">Could not load models (${escapeHtml(err.message)}).</td></tr>`;
  }
}

async function loadDashboard() {
  setError("");
  if (!currentSession?.access_token) {
    renderServiceStatus(true);
    return;
  }

  try {
    const creditsResp = await fetch(CREDITS_ENDPOINT, {
      headers: { Authorization: `Bearer ${currentSession.access_token}` },
    });

    const creditsData = await creditsResp.json().catch(() => ({}));
    if (!creditsResp.ok) {
      throw new Error(creditsData.message || creditsData.error || `HTTP ${creditsResp.status}`);
    }

    renderCredits(creditsData);
    await loadReferrals();
  } catch (err) {
    setError(`Failed to load account status: ${err.message}`);
  }
}

let currentReferralCode = "";

function renderReferrals(r) {
  currentReferralCode = r.code || "";
  const inviterCoins = Number(r.inviter_coins ?? 3);
  const inviteeCoins = Number(r.invitee_coins ?? 3);
  const stats = r.stats || {};

  $("referral-code-text").textContent = currentReferralCode || "—";
  $("referral-earned-badge").textContent = `${stats.coins_earned ?? 0} Rewards earned`;
  $("referral-rule-desc").textContent = r.referral_enabled === false
    ? "The referral program is currently paused."
    : `Share your link or code. You earn +${inviterCoins} Rewards and your friend earns +${inviteeCoins} Rewards once they upgrade to a Paid pass for the first time.`;
  $("ref-stat-total").textContent = String(stats.total_invited ?? 0);
  $("ref-stat-pending").textContent = String(stats.pending_count ?? 0);
  $("ref-stat-rewarded").textContent = String(stats.rewarded_count ?? 0);

  const statusEl = $("referral-referred-status");
  const applyForm = $("apply-ref-form");
  if (r.referred_by) {
    applyForm.classList.add("hidden");
    statusEl.classList.remove("hidden");
    if (r.referred_by.status === "rewarded") {
      statusEl.textContent = `Referred via ${r.referred_by.code} · +${r.referred_by.invitee_coins_granted} Rewards welcome bonus granted!`;
    } else {
      statusEl.textContent = `Referred via ${r.referred_by.code} · Pending: upgrade to a Paid pass once to unlock +${inviteeCoins} Rewards for you and +${inviterCoins} Rewards for your inviter.`;
    }
  } else if (r.referral_enabled !== false && !currentCredits?.is_paid) {
    statusEl.classList.add("hidden");
    applyForm.classList.remove("hidden");
  } else {
    statusEl.classList.add("hidden");
    applyForm.classList.add("hidden");
  }
}

async function loadReferrals() {
  if (!currentSession?.access_token) return;
  try {
    // Auto-apply any pending ?ref=CODE captured before sign-in
    let pendingRef = "";
    try {
      pendingRef = (localStorage.getItem(REF_STORAGE_KEY) || "").trim().toUpperCase();
    } catch (_) {}
    if (pendingRef) {
      try {
        localStorage.removeItem(REF_STORAGE_KEY);
      } catch (_) {}
      await fetch(REFERRALS_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${currentSession.access_token}`,
        },
        body: JSON.stringify({ code: pendingRef }),
      }).catch(() => {});
    }

    const resp = await fetch(REFERRALS_ENDPOINT, {
      headers: { Authorization: `Bearer ${currentSession.access_token}` },
    });
    if (!resp.ok) return;
    const data = await resp.json();
    renderReferrals(data);
  } catch (_) {
    // non-fatal
  }
}

function applyAuth(session) {
  currentSession = session;
  const signedIn = Boolean(session?.user);

  $("sidebar-account").classList.toggle("hidden", !signedIn);
  $("sidebar-signin-btn").classList.toggle("hidden", signedIn);
  $("signed-out-section").classList.toggle("hidden", signedIn);
  $("usage-section").classList.toggle("hidden", !signedIn);
  // Model availability and invite panels are hidden from the frontend.

  if (signedIn) {
    $("sidebar-email").textContent = session.user.email || session.user.id;
  } else {
    currentCredits = null;
  }

  loadDashboard();
}

// Event bindings
$("model-search").addEventListener("input", renderModels);

$("btn-refresh").addEventListener("click", async () => {
  const btn = $("btn-refresh");
  btn.disabled = true;
  btn.textContent = "Refreshing…";
  try {
    await loadDashboard();
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh";
  }
});

$("btn-signout").addEventListener("click", async () => {
  await supabase.auth.signOut();
  window.location.reload();
});

document.querySelectorAll("[data-convert-plan]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    if (!currentSession) return;
    const planId = btn.getAttribute("data-convert-plan");
    if (!planId) return;
    const statusEl = $("convert-status-msg");
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Converting…";
    if (statusEl) {
      statusEl.style.display = "block";
      statusEl.style.color = "var(--ink-secondary)";
      statusEl.textContent = "Converting Rewards into your pass…";
    }
    try {
      const resp = await fetch(CREDITS_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${currentSession.access_token}`,
          apikey: SUPABASE_PUBLISHABLE_KEY,
        },
        body: JSON.stringify({ plan_id: planId }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data.message || data.error || `HTTP ${resp.status}`);
      }
      if (statusEl) {
        statusEl.style.color = "var(--ok)";
        statusEl.textContent = `Success! Converted ${data.coins_spent} Rewards into +${data.days_added} pass days.`;
      }
      await loadDashboard();
    } catch (err) {
      if (statusEl) {
        statusEl.style.color = "var(--danger)";
        statusEl.textContent = err.message || "Could not convert Rewards.";
      }
    } finally {
      btn.textContent = origText;
      if (currentCredits) renderCredits(currentCredits);
    }
  });
});

$("redeem-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentSession?.access_token) return;
  const input = $("redeem-code-input");
  const btn = $("btn-redeem-code");
  const statusEl = $("redeem-status-msg");
  const code = (input.value || "").trim().toUpperCase();
  if (!code) return;

  btn.disabled = true;
  btn.textContent = "Redeeming…";
  statusEl.style.color = "var(--ink-muted)";
  statusEl.textContent = "Checking code…";

  try {
    const resp = await fetch(REDEEM_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${currentSession.access_token}`,
      },
      body: JSON.stringify({ code, turnstile_token: getTurnstileToken("turnstile-redeem") }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.message || data.error || `HTTP ${resp.status}`);
    }
    const parts = [];
    if (data.coins_granted > 0) parts.push(`+${data.coins_granted} Rewards`);
    if (data.bonus_pass_days > 0) parts.push(`+${data.bonus_pass_days}d Paid Pass`);
    statusEl.style.color = "var(--ok)";
    statusEl.textContent = `Redeemed ${data.code}: ${parts.join(" & ")} added to your account!`;
    input.value = "";
    await loadDashboard();
  } catch (err) {
    statusEl.style.color = "var(--danger)";
    statusEl.textContent = err.message || "Could not redeem code.";
  } finally {
    resetTurnstile("turnstile-redeem");
    btn.disabled = false;
    btn.textContent = "Redeem";
  }
});

mountTurnstile("turnstile-redeem");

$("btn-copy-ref-code")?.addEventListener("click", async (e) => {
  if (!currentReferralCode) return;
  try {
    await navigator.clipboard.writeText(currentReferralCode);
    e.currentTarget.textContent = "Copied";
    setTimeout(() => { e.currentTarget.textContent = "Copy Code"; }, 1400);
  } catch (_) {}
});

$("btn-copy-ref-link")?.addEventListener("click", async (e) => {
  if (!currentReferralCode) return;
  const link = `${window.location.origin}/login?ref=${encodeURIComponent(currentReferralCode)}`;
  try {
    await navigator.clipboard.writeText(link);
    e.currentTarget.textContent = "Copied Link";
    setTimeout(() => { e.currentTarget.textContent = "Copy Invite Link"; }, 1400);
  } catch (_) {}
});

$("apply-ref-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentSession?.access_token) return;
  const input = $("apply-ref-input");
  const btn = $("btn-apply-ref");
  const msgEl = $("apply-ref-msg");
  const code = (input.value || "").trim().toUpperCase();
  if (!code) return;

  btn.disabled = true;
  msgEl.style.color = "var(--ink-muted)";
  msgEl.textContent = "Applying…";
  try {
    const resp = await fetch(REFERRALS_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${currentSession.access_token}`,
      },
      body: JSON.stringify({ code }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.message || data.error || `HTTP ${resp.status}`);
    msgEl.style.color = "var(--ok)";
    msgEl.textContent = data.message || "Invite code applied!";
    input.value = "";
    await loadReferrals();
  } catch (err) {
    msgEl.style.color = "var(--danger)";
    msgEl.textContent = err.message || "Could not apply invite code.";
  } finally {
    btn.disabled = false;
  }
});

document.querySelectorAll("[data-copy]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const cmd = btn.dataset.copy || "";
    try {
      await navigator.clipboard.writeText(cmd);
      const prev = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1500);
    } catch (_) {
      // ignore clipboard errors
    }
  });
});

// Keep live countdowns fresh every 30s
setInterval(() => {
  if (currentCredits) renderCredits(currentCredits);
}, 30_000);

function updateUpgradeCtaCurrency() {
  const cta = $("btn-upgrade-cta");
  if (!cta) return;
  const info = getCurrencyState();
  const starting = formatFromMyr(14.99, info.currency);
  cta.textContent = `Upgrade Pass · from ${starting.text}`;
}

initCurrency();
mountCountrySelector($("country-selector-slot"), updateUpgradeCtaCurrency);
updateUpgradeCtaCurrency();

supabase.auth.onAuthStateChange((_event, session) => {
  applyAuth(session);
});

const { data } = await supabase.auth.getSession();
applyAuth(data.session);
