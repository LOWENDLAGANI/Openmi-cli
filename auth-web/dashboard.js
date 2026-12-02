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
  const maxSteps = Number(c.max_steps ?? (isUltra ? 700 : isPaid ? 70 : 40));

  renderServiceStatus(c.ai_enabled !== false);

  // Tier badges & CTA
  const tierText = isUltra ? "ULTRA" : isPaid ? "PAID" : (hasPaid && quotaWallet > 0) ? "PAYG" : "FREE";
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
      ? `PAYG (${fmtTokens(quotaWallet)} units · never expires)`
      : `Free starter · ${fmtTokens(quotaWallet)} units left`;
  $("sidebar-paid-until").textContent = paidNote;

  // Quota wallet & overage debt info
  $("metric-quota-wallet").textContent = debtUnits > 0
    ? `-${fmtTokens(debtUnits)} debt`
    : quotaWallet > 0
      ? `${fmtTokens(quotaWallet)} units`
      : "0 units";
  $("metric-reset-countdown").textContent = debtUnits > 0
    ? `Overage debt (${fmtTokens(debtUnits)} units) — top up to settle`
    : isPaid
      ? "Never-expiring PAYG wallet · covers pass overages automatically"
      : hasPaid
        ? "Never-expiring PAYG wallet (250k units / RM 1) · all models unlocked"
        : "One-time 1M free starter grant · free models only (no daily reset)";

  // Active Pass Bundle or Unified Starter / PAYG Wallet
  if (isPaid && passTotal > 0) {
    const poolLimit = Math.max(0, passTotal);
    const poolRemaining = Math.max(0, passRemaining);
    const remainingPct = Math.max(0, Math.min(100, Math.round((poolRemaining / poolLimit) * 100)));
    $("metric-daily-tokens").textContent = `${fmtTokens(poolRemaining)} / ${fmtTokens(poolLimit)}`;
    $("metric-token-pct").textContent = `${remainingPct}%`;
    const tokBar = $("bar-daily-tokens");
    tokBar.style.width = `${remainingPct}%`;
    tokBar.className = `progress-fill${remainingPct === 0 ? " is-danger" : remainingPct <= 20 ? " is-warn" : ""}`;
    $("metric-token-sub").textContent =
      poolRemaining === 0
        ? quotaWallet > 0
          ? "Pass bundle used — drawing seamlessly from PAYG wallet"
          : "Pass bundle exhausted — top up PAYG (RM 5 = 1.25M units) or renew pass"
        : `Pass bundle remaining · valid until ${fmtDate(activeUntil)}`;
  } else if (!hasPaid) {
    const cap = Math.max(1, starterQuota);
    const rem = Math.max(0, quotaWallet);
    const remainingPct = Math.max(0, Math.min(100, Math.round((rem / cap) * 100)));
    $("metric-daily-tokens").textContent = `${fmtTokens(rem)} / ${fmtTokens(cap)}`;
    $("metric-token-pct").textContent = `${remainingPct}%`;
    const tokBar = $("bar-daily-tokens");
    tokBar.style.width = `${remainingPct}%`;
    tokBar.className = `progress-fill${rem === 0 ? " is-danger" : remainingPct <= 20 ? " is-warn" : ""}`;
    $("metric-token-sub").textContent =
      rem === 0
        ? "One-time free starter quota finished — top up PAYG (RM 5 = 1.25M units) or grab a pass"
        : "One-time free starter quota remaining · free models only (no daily reset)";
  } else {
    $("metric-daily-tokens").textContent = quotaWallet > 0 ? `${fmtTokens(quotaWallet)} PAYG` : "0 units";
    $("metric-token-pct").textContent = quotaWallet > 0 ? "PAYG" : "0%";
    const tokBar = $("bar-daily-tokens");
    tokBar.style.width = quotaWallet > 0 ? "100%" : "0%";
    tokBar.className = `progress-fill${quotaWallet === 0 ? " is-danger" : ""}`;
    $("metric-token-sub").textContent =
      quotaWallet > 0
        ? "PAYG mode — billed directly from your never-expiring wallet"
        : "PAYG wallet empty — top up RM 5 (1.25M units) or grab a pass";
  }

  // Wallet & turns
  $("metric-max-steps").textContent = `${maxSteps} turns`;
  if ($("metric-pass-duration")) {
    $("metric-pass-duration").textContent = quotaWallet > 0 ? `${fmtTokens(quotaWallet)} units` : "0 units";
  }
  $("metric-wallet-line").textContent = `Promo Coins: ${wallet} ${wallet === 1 ? "Coin" : "Coins"} (1 Coin = ${fmtTokens(coinUnits)} units) · ${paidNote}`;

  // Wallet Coin -> Paid Plan conversion panel
  const cost15 = Number(c.pass_15_coin_cost ?? 15);
  const cost30 = Number(c.pass_30_coin_cost ?? 29);
  const costUltra = Number(c.ultra_30_coin_cost ?? 89);
  const walletBadge = $("convert-wallet-badge");
  if (walletBadge) walletBadge.textContent = `${wallet} ${wallet === 1 ? "Coin" : "Coins"}`;

  const updateConvertCard = (suffix, cost) => {
    const costEl = $(`convert-cost-${suffix}`);
    const barEl = $(`convert-bar-${suffix}`);
    const btnEl = $(`btn-convert-${suffix}`);
    const topupEl = $(`link-topup-${suffix}`);
    if (costEl) costEl.textContent = `${cost} Coins`;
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

  // PAYG status strip
  const desc = $("pass-status-desc");
  if (desc) {
    if (debtUnits > 0) {
      desc.textContent =
        `You have ${fmtTokens(debtUnits)} units of overage debt from your last turn. Your next top-up or pass purchase settles it automatically.`;
    } else if (quotaWallet > 0) {
      desc.textContent =
        `You have ${fmtTokens(quotaWallet)} never-expiring PAYG units. They cover pass overages and unlock all paid models automatically.`;
    } else {
      desc.textContent = "Top up RM 1+ on /pay to get 250,000 never-expiring PAYG units per RM 1 immediately (no manual conversion needed).";
    }
  }

  renderModels();
}

function renderModels() {
  const tbody = $("models-tbody");
  const q = ($("model-search").value || "").trim().toLowerCase();
  const isPaid = Boolean(currentCredits?.is_paid) || Number(currentCredits?.quota_wallet ?? 0) > 0;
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

function renderLedger(rows) {
  const tbody = $("ledger-tbody");
  if (!Array.isArray(rows) || rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">No credit activity recorded yet.</td></tr>`;
    return;
  }

  const kindLabels = {
    hour_charge: { label: "Hour Pass", cls: "badge-free" },
    hour_refund: { label: "Refund", cls: "badge-paid" },
    topup: { label: "Pass Top-up", cls: "badge-paid" },
    admin_grant: { label: "Credit Grant", cls: "badge-paid" },
    admin_pass: { label: "Pass Update", cls: "badge-paid" },
    redeem_code: { label: "Coin Code", cls: "badge-paid" },
    referral_bonus: { label: "Invite Bonus", cls: "badge-paid" },
    coin_convert: { label: "Plan Convert", cls: "badge-paid" },
    payment_convert: { label: "Payment -> Coins", cls: "badge-paid" },
    token_charge: { label: "Turn Charge", cls: "badge-free" },
    quota_topup: { label: "PAYG Top-Up", cls: "badge-paid" },
    starter_bonus: { label: "Starter Bonus", cls: "badge-paid" },
  };

  const fmtDelta = (n) => {
    const v = Number(n) || 0;
    if (v > 0) return `<span style="color:var(--ok);font-weight:600;">+${v.toLocaleString("en-US")}</span>`;
    if (v < 0) return `<span style="color:var(--ink-secondary);">${v.toLocaleString("en-US")}</span>`;
    return `<span style="color:var(--ink-muted);">0</span>`;
  };

  tbody.innerHTML = rows
    .map((r) => {
      const k = kindLabels[r.kind] || { label: r.kind || "Event", cls: "badge-free" };
      const unitDelta = r.unit_delta ?? r.daily_delta ?? 0;
      const coinDelta = r.coin_delta ?? r.wallet_delta ?? 0;
      return `
        <tr>
          <td class="mono" style="white-space:nowrap;">${escapeHtml(fmtDateTime(r.created_at))}</td>
          <td><span class="badge ${k.cls}">${escapeHtml(k.label)}</span></td>
          <td class="mono">${fmtDelta(unitDelta)}</td>
          <td class="mono">${fmtDelta(coinDelta)}</td>
          <td>${escapeHtml(r.note || r.reference || "—")}</td>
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
  await loadModels();

  if (!currentSession?.access_token) {
    renderServiceStatus(true);
    return;
  }

  try {
    const [creditsResp, ledgerRes] = await Promise.all([
      fetch(CREDITS_ENDPOINT, {
        headers: { Authorization: `Bearer ${currentSession.access_token}` },
      }),
      supabase
        .from("credit_ledger")
        .select("kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note, created_at")
        .order("created_at", { ascending: false })
        .limit(5),
    ]);

    const creditsData = await creditsResp.json().catch(() => ({}));
    if (!creditsResp.ok) {
      throw new Error(creditsData.message || creditsData.error || `HTTP ${creditsResp.status}`);
    }

    renderCredits(creditsData);
    renderLedger(ledgerRes.error ? [] : ledgerRes.data || []);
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
  $("referral-earned-badge").textContent = `${stats.coins_earned ?? 0} Coins earned`;
  $("referral-rule-desc").textContent = r.referral_enabled === false
    ? "The referral program is currently paused."
    : `Share your link or code. You earn +${inviterCoins} Coins and your friend earns +${inviteeCoins} Coins once they upgrade to a Paid pass for the first time.`;
  $("ref-stat-total").textContent = String(stats.total_invited ?? 0);
  $("ref-stat-pending").textContent = String(stats.pending_count ?? 0);
  $("ref-stat-rewarded").textContent = String(stats.rewarded_count ?? 0);

  const statusEl = $("referral-referred-status");
  const applyForm = $("apply-ref-form");
  if (r.referred_by) {
    applyForm.classList.add("hidden");
    statusEl.classList.remove("hidden");
    if (r.referred_by.status === "rewarded") {
      statusEl.textContent = `Referred via ${r.referred_by.code} · +${r.referred_by.invitee_coins_granted} Coins welcome bonus granted!`;
    } else {
      statusEl.textContent = `Referred via ${r.referred_by.code} · Pending: upgrade to a Paid pass once to unlock +${inviteeCoins} Coins for you and +${inviterCoins} Coins for your inviter.`;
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
  $("activity").classList.toggle("hidden", !signedIn);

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
      statusEl.textContent = "Converting wallet coins into your paid pass…";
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
        statusEl.textContent = `Success! Converted ${data.coins_spent} coins into +${data.days_added} paid days.`;
      }
      await loadDashboard();
    } catch (err) {
      if (statusEl) {
        statusEl.style.color = "var(--danger)";
        statusEl.textContent = err.message || "Could not convert coins.";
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
    if (data.coins_granted > 0) parts.push(`+${data.coins_granted} Coins`);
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
