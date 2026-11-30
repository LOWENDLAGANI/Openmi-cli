import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { mountTurnstile, getTurnstileToken, resetTurnstile } from "/turnstile.js";
import {
  initCurrency,
  getCurrencyState,
  convertFromMyr,
  convertToMyr,
  formatMoney,
  formatFromMyr,
  isZeroDecimalCurrency,
  mountCountrySelector,
} from "./currency.js";

const SUPABASE_URL = "https://umjlmqeghfrfpduhkits.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_5VfWWlMRio4X-dCfq8IZnw_oYPbh6db";
const PAYMENTS_ENDPOINT = `${SUPABASE_URL}/functions/v1/payments`;
const DEFAULT_PAYMENT_LINK = "https://sociabuzz.com/minetallestmc/tribe";

const DEFAULT_PLANS = [
  {
    id: "pass-30",
    name: "30-day pass",
    price_myr: 29,
    days: 30,
    upfront_credit: 3,
    daily_credits: 15,
  },
  {
    id: "pass-15",
    name: "15-day pass",
    price_myr: 14.99,
    days: 15,
    upfront_credit: 2,
    daily_credits: 15,
  },
];

const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});

const $ = (id) => document.getElementById(id);

let currentSession = null;
let loadedPlans = [...DEFAULT_PLANS];
let lastPaymentLink = DEFAULT_PAYMENT_LINK;
let lastPaused = false;

function showStatus(msg, kind = "") {
  const el = $("status-msg");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.className = `status-msg${kind ? ` is-${kind}` : ""}`;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().slice(0, 10);
}

function daysUntil(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.ceil(ms / (1000 * 60 * 60 * 24));
}

function renderPlans(plans, paymentLink, paused) {
  // Always put 30-day pass first (Most popular), then 15-day pass, then Free tier
  const source = Array.isArray(plans) && plans.length > 0 ? plans : DEFAULT_PLANS;
  const ordered = [...source].sort((a, b) => Number(b.days || 0) - Number(a.days || 0));
  loadedPlans = ordered;
  lastPaymentLink = paymentLink;
  lastPaused = paused;

  const currState = getCurrencyState();
  const myrFlow = $("myr-how-it-works");
  if (myrFlow) {
    myrFlow.classList.toggle("hidden", (currState?.currency || "MYR").toUpperCase() !== "MYR");
  }
  const freePrice = formatFromMyr(0, currState.currency);

  const paidCards = ordered
    .map((p) => {
      const isPopular = p.id === "pass-30" || Number(p.days) >= 30;
      const tag = isPopular ? "Most popular" : "Fixed term";
      const priceInfo = formatFromMyr(p.price_myr, currState.currency);
      const priceNote = `<p class="plan-price-note">One-time payment via Sociabuzz · no auto-renewal</p>`;
      const btnCls = isPopular ? "btn btn-primary" : "btn btn-secondary";
      const ctaLabel = isPopular ? `Get ${escapeHtml(p.name)} →` : `Get ${escapeHtml(p.name)}`;
      const cta = paused
        ? `<button type="button" class="btn btn-secondary" disabled>Checkout paused</button>`
        : `<a href="${escapeHtml(paymentLink)}" target="_blank" rel="noopener noreferrer" class="${btnCls}" data-select-plan="${escapeHtml(p.id)}">${ctaLabel}</a>`;

      return `
        <article class="plan-card${isPopular ? " is-popular" : ""}">
          <div class="plan-head">
            <h2 class="plan-title">${escapeHtml(p.name)}</h2>
            <span class="plan-tag">${tag}</span>
          </div>
          <p class="plan-submeta">3.3× daily quota · +${p.upfront_credit} Wallet Coins</p>
          <div class="plan-price-row">
            <span class="plan-price">${escapeHtml(priceInfo.text)}</span>
            <span class="plan-period">/ ${p.days} days</span>
          </div>
          ${priceNote}
          ${cta}
          <div class="plan-divider" aria-hidden="true"></div>
          <ul class="plan-features">
            <li>
              <div class="plan-feature-title">Over 3.3× higher daily quota</div>
              <div class="plan-feature-desc">Much larger daily allowance than Free (resets 00:00 UTC). Switch models mid-chat for free.</div>
            </li>
            <li>
              <div class="plan-feature-title">Extended 70 turns/prompt</div>
              <div class="plan-feature-desc">Longer autonomous agent loops vs 40 turns/prompt on Free.</div>
            </li>
            <li>
              <div class="plan-feature-title">Unlocks all Paid-only models</div>
              <div class="plan-feature-desc">Full access to frontier coding models alongside Free-tier models in Openmi CLI.</div>
            </li>
            <li>
              <div class="plan-feature-title">+${p.upfront_credit} upfront Wallet Coins</div>
              <div class="plan-feature-desc">Convert Coins anytime into your non-expiring backup tank when your daily quota hits 0%.</div>
            </li>
            <li>
              <div class="plan-feature-title">Extendable pass, never auto-renews</div>
              <div class="plan-feature-desc">One-time ${p.days}-day pass that extends from your current end date.</div>
            </li>
          </ul>
        </article>
      `;
    })
    .join("");

  const freeCard = `
    <article class="plan-card">
      <div class="plan-head">
        <h2 class="plan-title">Free tier</h2>
        <span class="plan-tag">Always free</span>
      </div>
      <p class="plan-submeta">Standard daily quota · 40 turns/prompt</p>
      <div class="plan-price-row">
        <span class="plan-price">${escapeHtml(freePrice.text)}</span>
        <span class="plan-period">/ forever</span>
      </div>
      <a href="/dashboard" class="btn btn-secondary">Open dashboard</a>
      <div class="plan-divider" aria-hidden="true"></div>
      <ul class="plan-features">
        <li>
          <div class="plan-feature-title">Daily quota included</div>
          <div class="plan-feature-desc">Resets every day at 00:00 UTC. Switch between Free-tier models anytime at zero extra cost.</div>
        </li>
        <li>
          <div class="plan-feature-title">Non-expiring backup tank</div>
          <div class="plan-feature-desc">Convert Coins into a permanent backup tank whenever you need extra capacity.</div>
        </li>
        <li>
          <div class="plan-feature-title">Instant CLI workspace</div>
          <div class="plan-feature-desc">Sign in with openmi login and start coding right away — no card required.</div>
        </li>
      </ul>
    </article>
  `;

  const grid = $("plans-grid");
  grid.innerHTML = paidCards + freeCard;

  // Keep receipt form's plan dropdown labels synced with the selected currency
  const planSelect = $("plan-select");
  if (planSelect) {
    const urlPlan = new URLSearchParams(window.location.search).get("plan");
    const prevVal = planSelect.value;
    planSelect.innerHTML =
      ordered
        .map((p) => {
          const info = formatFromMyr(p.price_myr, currState.currency);
          const priceLabel = info.text;
          return `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(priceLabel)} · +${p.upfront_credit} Wallet Coins)</option>`;
        })
        .join("") +
      `<option value="wallet-topup">Top up Wallet Coins (any amount)</option>`;
    if (prevVal && (prevVal === "wallet-topup" || ordered.some((p) => p.id === prevVal))) {
      planSelect.value = prevVal;
    } else if (urlPlan && (urlPlan === "wallet-topup" || ordered.some((p) => p.id === urlPlan))) {
      planSelect.value = urlPlan;
    }
  }

  // Clicking a pass button pre-selects that plan and opens the 3-second Sociabuzz confirmation modal
  grid.querySelectorAll("[data-select-plan]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.preventDefault();
      const planId = el.getAttribute("data-select-plan");
      const select = $("plan-select");
      if (select && planId) {
        select.value = planId;
        syncAmountWithPlan(true);
      }
      const href = el.getAttribute("href");
      if (href) {
        openPayConfirmModal(href, planId);
      }
    });
  });
}

let pendingCheckoutUrl = "";
let payCountdownTimer = null;
let currentIntentCode = "";
let awaitingCheckoutReturn = false;

function closePayConfirmModal() {
  if (payCountdownTimer) {
    clearInterval(payCountdownTimer);
    payCountdownTimer = null;
  }
  pendingCheckoutUrl = "";
  currentIntentCode = "";
  $("pay-confirm-modal")?.classList.add("hidden");
}

async function fetchPaymentIntentCode(planId) {
  const box = $("pay-intent-box");
  const codeEl = $("pay-intent-code");
  const copyBtn = $("pay-intent-copy");
  const bodyEl = $("pay-modal-body");
  if (!box || !codeEl) return;

  const isMyr = (getCurrencyState()?.currency || "MYR").toUpperCase() === "MYR";

  if (!isMyr) {
    box.classList.add("hidden");
    currentIntentCode = "";
    if (bodyEl) {
      bodyEl.innerHTML =
        "Please enter the exact amount in your local currency. Once the transaction is complete, submit your receipt or proof of payment on this page for manual verification. This process typically takes between 10 minutes and 24 hours.";
    }
    return;
  }

  if (bodyEl) {
    bodyEl.innerHTML =
      "Paste your unique payment code below into the <strong>Sociabuzz Message</strong> box so your MYR pass activates <strong>automatically</strong> after payment. If you forget the code or your pass doesn't activate within a minute, you can still upload your receipt below for manual review.";
  }

  if (!currentSession?.access_token || (planId !== "pass-15" && planId !== "pass-30")) {
    box.classList.add("hidden");
    currentIntentCode = "";
    return;
  }

  box.classList.remove("hidden");
  codeEl.textContent = "Generating…";
  if (copyBtn) copyBtn.textContent = "Copy Code";
  currentIntentCode = "";

  try {
    const res = await fetch(PAYMENTS_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${currentSession.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "create_intent", plan_id: planId }),
    });
    const data = await res.json();
    if (res.ok && data?.intent?.code) {
      currentIntentCode = data.intent.code;
      codeEl.textContent = currentIntentCode;
    } else {
      box.classList.add("hidden");
    }
  } catch {
    box.classList.add("hidden");
  }
}

$("pay-intent-copy")?.addEventListener("click", async () => {
  if (!currentIntentCode) return;
  const copyBtn = $("pay-intent-copy");
  try {
    await navigator.clipboard.writeText(currentIntentCode);
    if (copyBtn) {
      copyBtn.textContent = "Copied!";
      setTimeout(() => {
        if (copyBtn) copyBtn.textContent = "Copy Code";
      }, 2000);
    }
  } catch {
    // Fallback if clipboard API is blocked
    if (copyBtn) copyBtn.textContent = currentIntentCode;
  }
});

function openPayConfirmModal(url, planId = "") {
  const modal = $("pay-confirm-modal");
  const continueBtn = $("pay-modal-continue");
  if (!modal || !continueBtn) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }

  if (payCountdownTimer) {
    clearInterval(payCountdownTimer);
    payCountdownTimer = null;
  }

  pendingCheckoutUrl = url;
  let remaining = 3;
  continueBtn.disabled = true;
  continueBtn.textContent = `Continue (${remaining}s)`;
  modal.classList.remove("hidden");
  fetchPaymentIntentCode(planId);

  payCountdownTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(payCountdownTimer);
      payCountdownTimer = null;
      continueBtn.disabled = false;
      continueBtn.textContent = "Continue";
    } else {
      continueBtn.textContent = `Continue (${remaining}s)`;
    }
  }, 1000);
}

$("pay-modal-cancel")?.addEventListener("click", closePayConfirmModal);

$("pay-confirm-modal")?.addEventListener("click", (e) => {
  if (e.target === $("pay-confirm-modal")) {
    closePayConfirmModal();
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("pay-confirm-modal")?.classList.contains("hidden")) {
    closePayConfirmModal();
  }
});

$("pay-modal-continue")?.addEventListener("click", () => {
  const url = pendingCheckoutUrl;
  const codeToCopy = currentIntentCode;
  if (codeToCopy) {
    navigator.clipboard?.writeText(codeToCopy).catch(() => {});
  }
  awaitingCheckoutReturn = true;
  closePayConfirmModal();
  if (url) {
    window.open(url, "_blank", "noopener,noreferrer");
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && awaitingCheckoutReturn) {
    awaitingCheckoutReturn = false;
    loadPayments();
  }
});

function renderReviewBanner(requests) {
  const banner = $("review-notice-banner");
  const titleEl = $("review-notice-title");
  const bodyEl = $("review-notice-body");
  if (!banner || !titleEl || !bodyEl) return;

  const flagged = (Array.isArray(requests) ? requests : []).filter(
    (r) => r.status === "pending" && r.source === "sociabuzz_webhook",
  );
  const manualPending = (Array.isArray(requests) ? requests : []).filter(
    (r) => r.status === "pending" && r.source !== "sociabuzz_webhook",
  );

  if (flagged.length > 0) {
    const latest = flagged[0];
    const cleanReason = (latest.note || "Requires manual verification by an operator.")
      .replace(/\s*—\s*approve as pass-15 or reject/i, "");
    titleEl.textContent = "SociaBuzz payment received — operator review required";
    bodyEl.innerHTML =
      `We received your payment (ref <code class="mono">${escapeHtml(latest.reference)}</code>), ` +
      `but it could not be auto-activated yet.<br><strong>Reason:</strong> ${escapeHtml(cleanReason)}<br>` +
      `<span class="muted">An operator will review and activate or adjust your pass shortly — no need to re-upload a receipt.</span>`;
    banner.classList.remove("hidden");
  } else if (manualPending.length > 0) {
    const latest = manualPending[0];
    titleEl.textContent = "Payment receipt pending operator review";
    bodyEl.innerHTML =
      `Your manual receipt for <strong>${escapeHtml(latest.plan_id)}</strong> ` +
      `(ref <code class="mono">${escapeHtml(latest.reference)}</code>) is in the review queue. ` +
      `Activation typically takes 10 minutes to 24 hours.`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

function renderRequests(requests) {
  renderReviewBanner(requests);
  const list = $("requests-list");
  if (!Array.isArray(requests) || requests.length === 0) {
    list.innerHTML = `<p class="muted" style="margin:0;">No receipt submissions yet.</p>`;
    return;
  }
  list.innerHTML = requests
    .map((r) => {
      const pillClass =
        r.status === "approved" || r.status === "converted"
          ? "pill-approved"
          : r.status === "rejected"
            ? "pill-rejected"
            : "pill-pending";
      const statusText =
        r.status === "converted"
          ? `Converted to +${r.credit_granted || 0} coins`
          : r.status;
      const receiptLink = r.receipt_url
        ? `<a href="${escapeHtml(r.receipt_url)}" target="_blank" rel="noopener noreferrer" class="link-btn">View receipt</a>`
        : "";
      const noteLine = r.decision_note
        ? `<div class="muted">Operator note: ${escapeHtml(r.decision_note)}</div>`
        : r.status === "pending" && r.source === "sociabuzz_webhook" && r.note
          ? `<div class="muted">Review reason: ${escapeHtml(r.note.replace(/\s*—\s*approve as pass-15 or reject/i, ""))}</div>`
          : "";
      const currState = getCurrencyState();
      const amountLabel = formatFromMyr(r.amount_myr, currState.currency).text;
      return `
        <div class="req-row">
          <div>
            <div><strong>${escapeHtml(r.plan_id)}</strong> · <span class="mono">${escapeHtml(amountLabel)}</span> · <span class="mono">${escapeHtml(r.reference)}</span></div>
            <div class="muted">Submitted ${escapeHtml(fmtDate(r.created_at))}${r.credit_granted ? ` · +${r.credit_granted} Coins` : ""}</div>
            ${noteLine}
          </div>
          <div style="display:flex;align-items:center;gap:10px;">
            ${receiptLink}
            <span class="pill ${pillClass}">${escapeHtml(statusText)}</span>
          </div>
        </div>
      `;
    })
    .join("");
}

let lastRequests = [];

async function loadPayments() {
  if (!currentSession?.access_token) return;
  showStatus("");
  try {
    const resp = await fetch(PAYMENTS_ENDPOINT, {
      headers: { Authorization: `Bearer ${currentSession.access_token}` },
    });
    const data = await resp.json();
    if (!resp.ok) {
      showStatus(data.message || data.error || "Failed to load billing status.", "error");
      return;
    }

    const c = data.credits || {};
    const isPaid = Boolean(c.is_paid);
    const tierEl = $("stat-tier");
    tierEl.textContent = isPaid ? "PAID" : "FREE";
    tierEl.className = `tier-badge ${isPaid ? "is-paid" : "is-free"}`;

    const paidPill = $("stat-paid-until");
    if (isPaid && c.paid_until) {
      const dLeft = daysUntil(c.paid_until);
      paidPill.textContent = `Active until ${fmtDate(c.paid_until)}${dLeft > 0 ? ` (${dLeft} days left)` : ""}`;
      paidPill.className = "active-pill";
    } else {
      paidPill.textContent = "Free tier · resets 00:00 UTC";
      paidPill.className = "active-pill is-free";
    }

    const qLimit = Number(c.daily_quota_limit ?? (c.is_paid ? 500000 : 150000));
    const qUsed = Number(c.daily_quota_used ?? 0);
    const qRem = Math.max(0, qLimit - qUsed);
    const remPct = qLimit > 0 ? Math.max(0, Math.min(100, Math.round((qRem / qLimit) * 100))) : 100;
    $("stat-daily").textContent = `${remPct}%`;
    const coins = Number(c.wallet_credit ?? 0);
    $("stat-wallet").textContent = `${coins} ${coins === 1 ? "Coin" : "Coins"}`;

    const paused = Boolean(data.topup_paused);
    $("paused-banner").classList.toggle("hidden", !paused);
    $("receipt-form").classList.toggle("hidden", paused);

    lastRequests = data.requests || [];
    renderPlans(data.plans || DEFAULT_PLANS, data.payment_link || DEFAULT_PAYMENT_LINK, paused);
    renderRequests(lastRequests);
    syncAmountWithPlan(true);
  } catch (err) {
    showStatus(err.message || "Network error loading billing data.", "error");
  }
}

function syncAmountWithPlan(force = false) {
  const planId = $("plan-select").value;
  const currState = getCurrencyState();
  const labelEl = $("amount-label");
  const input = $("amount-input");

  if (planId === "wallet-topup") {
    const conv = convertFromMyr(1, currState.currency);
    const curr = conv.currency;
    const isZeroDec = isZeroDecimalCurrency(curr);
    if (labelEl) labelEl.textContent = `Amount Paid (${curr})`;
    input.step = isZeroDec ? "1" : "0.01";
    input.min = isZeroDec ? "1" : "0.01";
    input.placeholder = isZeroDec ? "0" : "0.00";
    if (force) {
      input.value = "";
    }
    return;
  }

  const plan = loadedPlans.find((p) => p.id === planId);
  if (!plan) return;
  const conv = convertFromMyr(plan.price_myr, currState.currency);
  const curr = conv.currency;
  const isZeroDec = isZeroDecimalCurrency(curr);
  const formattedVal = isZeroDec ? String(Math.round(conv.amount)) : conv.amount.toFixed(2);
  const minVal = isZeroDec ? String(Math.max(1, Math.floor(conv.amount * 0.95))) : Math.max(0.01, conv.amount * 0.95).toFixed(2);

  if (labelEl) labelEl.textContent = `Amount Paid (${curr})`;

  input.step = isZeroDec ? "1" : "0.01";
  input.min = minVal;
  input.placeholder = formattedVal;
  if (force || !input.value) {
    input.value = formattedVal;
  }
}

$("plan-select").addEventListener("change", () => syncAmountWithPlan(true));

$("receipt-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentSession?.access_token) return;
  showStatus("");

  const fileInput = $("receipt-file");
  const file = fileInput.files?.[0];
  if (!file) {
    showStatus("Please attach your receipt file.", "error");
    return;
  }
  if (file.size > 5 * 1024 * 1024) {
    showStatus("Receipt file must be 5 MB or smaller.", "error");
    return;
  }

  const currState = getCurrencyState();
  const localAmount = Number($("amount-input").value.trim());
  const conv = convertFromMyr(1, currState.currency);
  const activeCurr = conv.currency;
  const amountMyr = Math.round(convertToMyr(localAmount, activeCurr) * 100) / 100;
  const rawNote = $("note-input").value.trim();
  const noteWithCurrency = activeCurr === "MYR"
    ? rawNote
    : `[Paid ${formatMoney(localAmount, activeCurr)}]${rawNote ? " " + rawNote : ""}`;

  const fd = new FormData();
  fd.append("plan_id", $("plan-select").value);
  fd.append("amount_myr", String(amountMyr));
  fd.append("reference", $("ref-input").value.trim());
  fd.append("note", noteWithCurrency.slice(0, 500));
  fd.append("receipt", file);
  fd.append("turnstile_token", getTurnstileToken("turnstile-pay"));

  const btn = $("submit-btn");
  btn.disabled = true;
  btn.textContent = "Uploading…";

  try {
    const resp = await fetch(PAYMENTS_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${currentSession.access_token}` },
      body: fd,
    });
    const data = await resp.json();
    if (!resp.ok) {
      showStatus(data.message || data.error || "Upload failed.", "error");
      return;
    }
    $("ref-input").value = "";
    $("note-input").value = "";
    fileInput.value = "";
    showStatus("Receipt submitted! Your pass will activate once approved by the operator.", "ok");
    await loadPayments();
  } catch (err) {
    showStatus(err.message || "Network error uploading receipt.", "error");
  } finally {
    resetTurnstile("turnstile-pay");
    btn.disabled = false;
    btn.textContent = "Submit Receipt for Approval →";
  }
});

$("btn-signout").addEventListener("click", async () => {
  await supabase.auth.signOut();
  window.location.reload();
});

function renderAuth(session) {
  currentSession = session;
  if (session?.user) {
    $("signed-out-view").classList.add("hidden");
    $("signed-in-view").classList.remove("hidden");
    $("account-bar").classList.remove("hidden");
    $("user-email").textContent = session.user.email || session.user.id;
    loadPayments();
  } else {
    $("signed-in-view").classList.add("hidden");
    $("account-bar").classList.add("hidden");
    $("signed-out-view").classList.remove("hidden");
    renderPlans(DEFAULT_PLANS, DEFAULT_PAYMENT_LINK, false);
  }
}

// Initialize country/currency detection & mount topbar selector
initCurrency();
mountCountrySelector($("country-selector-slot"), () => {
  renderPlans(loadedPlans, lastPaymentLink, lastPaused);
  if (lastRequests.length > 0) renderRequests(lastRequests);
  syncAmountWithPlan(true);
});

// Render default plans immediately so the page never flashes empty
renderPlans(DEFAULT_PLANS, DEFAULT_PAYMENT_LINK, false);

supabase.auth.onAuthStateChange((_event, session) => {
  renderAuth(session);
});

const { data } = await supabase.auth.getSession();
renderAuth(data.session);
mountTurnstile("turnstile-pay");
