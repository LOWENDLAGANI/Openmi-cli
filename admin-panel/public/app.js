const $ = (id) => document.getElementById(id);

let state = {
  settings: null,
  models: [],
  users: [],
  payments: [],
};

let toastTimer = null;
function showToast(msg, isError = false) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.toggle("is-error", isError);
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}

function setGlobalError(msg) {
  const el = $("global-error");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
  } else {
    el.textContent = msg;
    el.classList.remove("hidden");
  }
}

function showAuthGate(message = "") {
  $("app-topbar").classList.add("hidden");
  $("app-main").classList.add("hidden");
  $("auth-gate").classList.remove("hidden");
  const errEl = $("auth-error");
  if (message) {
    errEl.textContent = message;
    errEl.classList.remove("hidden");
  } else {
    errEl.textContent = "";
    errEl.classList.add("hidden");
  }
  const input = $("auth-passphrase");
  if (input) input.focus();
}

function showConsole() {
  $("auth-gate").classList.add("hidden");
  $("app-topbar").classList.remove("hidden");
  $("app-main").classList.remove("hidden");
}

async function api(path, options = {}) {
  const resp = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401 && path !== "/api/auth") {
    showAuthGate("Session locked or expired. Enter passphrase to continue.");
    throw new Error(data.error || "Unauthorized");
  }
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

function fmtShortDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function fmtMinsLeft(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const mins = Math.ceil(ms / 60000);
  return `${mins}m left`;
}

function renderSettings(s) {
  state.settings = s;
  const prevOpenIds = new Set(state.models.filter((m) => m._fallbacksOpen && m.id).map((m) => m.id));
  state.models = (s.models || []).map((m) => ({
    ...m,
    token_multiplier: typeof m.token_multiplier === "number" && Number.isFinite(m.token_multiplier) ? m.token_multiplier : 1,
    paid_only: Boolean(m.paid_only),
    fallbacks: (Array.isArray(m.fallbacks) ? m.fallbacks : []).slice(0, 10).map((fb, fbIdx) => ({
      ...fb,
      api_key: "",
      _orig_idx: fbIdx,
    })),
    _fallbacksOpen: prevOpenIds.has(m.id),
  }));

  $("project-url").textContent = s.supabase_url || "Supabase";

  const toggle = $("ai-enabled-toggle");
  const wrap = $("status-switch-wrap");
  const label = $("ai-status-label");
  toggle.checked = Boolean(s.ai_enabled);
  wrap.classList.toggle("is-online", Boolean(s.ai_enabled));
  wrap.classList.toggle("is-paused", !s.ai_enabled);
  label.textContent = s.ai_enabled ? "AI Online" : "AI Paused";

  const captchaEnabled = s.captcha_enabled !== false;
  const captchaToggle = $("captcha-enabled-toggle");
  const captchaWrap = $("captcha-switch-wrap");
  const captchaLabel = $("captcha-status-label");
  if (captchaToggle && captchaWrap && captchaLabel) {
    captchaToggle.checked = captchaEnabled;
    captchaWrap.classList.toggle("is-online", captchaEnabled);
    captchaWrap.classList.toggle("is-paused", !captchaEnabled);
    captchaLabel.textContent = captchaEnabled ? "CAPTCHA On" : "CAPTCHA Off";
  }
  const captchaBanner = $("captcha-disabled-banner");
  if (captchaBanner) {
    captchaBanner.classList.toggle("hidden", captchaEnabled);
  }

  $("metric-ai").textContent = s.ai_enabled ? "Online" : "Paused";
  $("metric-ai").style.color = s.ai_enabled ? "var(--ok)" : "var(--danger)";
  $("metric-key").textContent = s.has_api_key ? s.llm_api_key_masked : "Not set (env fallback)";

  $("llm-base-url").value = s.llm_base_url || "";
  $("llm-default-model").value = s.llm_default_model || "";
  $("free-starter-quota").value = s.free_starter_quota ?? 1000000;
  $("pass-15-quota").value = s.pass_15_quota ?? 2500000;
  $("pass-30-quota").value = s.pass_30_quota ?? 5000000;
  $("ultra-30-quota").value = s.ultra_30_quota ?? 15000000;
  $("coin-quota-units").value = s.coin_quota_units ?? 250000;
  $("default-token-multiplier").value = s.default_token_multiplier ?? 1.0;
  $("free-rpm").value = s.free_rpm ?? 30;
  $("paid-rpm").value = s.paid_rpm ?? 60;
  $("free-burst-10s").value = s.free_burst_10s ?? 10;
  $("paid-burst-10s").value = s.paid_burst_10s ?? 20;
  $("free-tpm").value = s.free_tpm ?? 400000;
  $("paid-tpm").value = s.paid_tpm ?? 1000000;
  $("free-max-concurrency").value = s.free_max_concurrency ?? 3;
  $("paid-max-concurrency").value = s.paid_max_concurrency ?? 6;
  $("free-max-input-tokens").value = s.free_max_input_tokens ?? 100000;
  $("paid-max-input-tokens").value = s.paid_max_input_tokens ?? 180000;
  $("free-max-output-tokens").value = s.free_max_output_tokens ?? 8192;
  $("paid-max-output-tokens").value = s.paid_max_output_tokens ?? 16384;
  $("ip-chat-rpm").value = s.ip_chat_rpm ?? 90;
  $("global-chat-rpm").value = s.global_chat_rpm ?? 600;
  $("global-daily-token-limit").value = s.global_daily_token_limit ?? 20000000;
  $("payment-link").value = s.payment_link || "https://sociabuzz.com/minetallestmc/tribe";
  $("topup-paused").checked = Boolean(s.topup_paused);
  $("referral-enabled").checked = s.referral_enabled !== false;
  $("referral-inviter-coins").value = s.referral_inviter_coins ?? 3;
  $("referral-invitee-coins").value = s.referral_invitee_coins ?? 3;
  $("pass-15-coin-cost").value = s.pass_15_coin_cost ?? 15;
  $("pass-30-coin-cost").value = s.pass_30_coin_cost ?? 29;
  $("llm-api-key").value = "";
  $("current-key-hint").textContent = s.has_api_key
    ? `Stored: ${s.llm_api_key_masked}`
    : "No DB key stored (falls back to Supabase secret)";

  renderModels();
}

function renderPayments(requests, pendingCount) {
  state.payments = requests || [];
  $("metric-pending").textContent = String(pendingCount ?? 0);
  $("metric-pending").style.color = pendingCount > 0 ? "var(--danger)" : "var(--ok)";

  const tbody = $("payments-tbody");
  if (state.payments.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">No payment receipts submitted yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = "";
  for (const r of state.payments) {
    const isWalletTopup = r.plan_id === "wallet-topup";
    const defaultCredit = isWalletTopup
      ? Math.max(1, Math.floor(Number(r.amount_myr) || 0))
      : r.plan_id === "pass-30"
        ? 3
        : 2;
    const badgeClass =
      r.status === "approved" || r.status === "converted"
        ? "badge-active"
        : r.status === "rejected"
          ? "badge-banned"
          : "badge-zero";
    const statusLabel =
      r.status === "converted"
        ? `converted (+${r.credit_granted || 0} coins)`
        : r.status;
    const receiptLink = r.receipt_url
      ? `<a href="${escapeAttr(r.receipt_url)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm btn-ghost">Open Receipt ↗</a>`
      : r.source === "sociabuzz_webhook"
        ? `<span class="badge badge-active">SociaBuzz Webhook</span>`
        : `<span class="hint">Expired link</span>`;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>
        <div class="user-email">${escapeHtml(r.user_email)}</div>
        <div class="user-id">Bal: ${r.user_balance}d + ${r.user_wallet_credit}w${r.user_paid_until ? ` · Paid until ${fmtShortDate(r.user_paid_until)}` : ""}</div>
      </td>
      <td>
        <div><strong>${escapeHtml(r.plan_id)}</strong> · <span class="mono">RM ${Number(r.amount_myr).toFixed(2)}</span></div>
        <div class="hint">${fmtShortDate(r.created_at)}${r.intent_code ? ` · <span class="mono">${escapeHtml(r.intent_code)}</span>` : ""}</div>
      </td>
      <td>
        <div class="mono">${escapeHtml(r.reference)}</div>
        ${r.note ? `<div class="hint">${escapeHtml(r.note)}</div>` : ""}
        <div style="margin-top:4px;">${receiptLink}</div>
      </td>
      <td>
        <span class="badge ${badgeClass}">${escapeHtml(statusLabel)}</span>
        ${r.decision_note ? `<div class="hint">${escapeHtml(r.decision_note)}</div>` : ""}
      </td>
      <td class="col-actions">
        ${
          r.status === "pending"
            ? `<div style="display:flex;flex-direction:column;gap:6px;min-width:220px;">
                 <div style="display:flex;gap:6px;align-items:center;">
                   <input type="number" min="0" max="100000" step="1" class="input mono" style="width:74px;" data-credit value="${defaultCredit}" title="Coins to credit" />
                   <input type="text" class="input" style="flex:1;" data-note placeholder="Note (optional)" />
                 </div>
                 <div class="row-actions" style="flex-wrap:wrap;">
                   ${isWalletTopup ? "" : `<button type="button" class="btn btn-sm btn-primary" data-approve>Approve</button>`}
                   ${r.plan_id === "pass-30" ? `<button type="button" class="btn btn-sm btn-ghost" data-approve-15 title="Downgrade underpaid pass-30 and grant 15-day pass (+2 coins)">Approve as 15d</button>` : ""}
                   <button type="button" class="btn btn-sm btn-ghost" data-convert title="Credit exact coins into user's wallet without activating a pass">${isWalletTopup ? "Credit Coins" : "Convert to Coins"}</button>
                   <button type="button" class="btn btn-sm btn-danger-ghost" data-reject>Reject</button>
                 </div>
               </div>`
            : `<span class="hint">${r.credit_granted ? `+${r.credit_granted} wallet coins` : "—"}</span>`
        }
      </td>
    `;

    if (r.status === "pending") {
      const creditInput = tr.querySelector("[data-credit]");
      const noteInput = tr.querySelector("[data-note]");
      const approveBtn = tr.querySelector("[data-approve]");
      const approve15Btn = tr.querySelector("[data-approve-15]");
      const convertBtn = tr.querySelector("[data-convert]");
      const rejectBtn = tr.querySelector("[data-reject]");

      const handleDecision = async (decision, btn, overridePlanId = null) => {
        const coins = overridePlanId === "pass-15" ? 2 : Math.floor(Number(creditInput.value) || 0);
        if (decision === "converted" && coins <= 0) {
          showToast("Enter a positive number of coins to credit.", true);
          creditInput.focus();
          return;
        }
        btn.disabled = true;
        try {
          await api("/api/payments", {
            method: "POST",
            body: JSON.stringify({
              action: "review",
              id: r.id,
              decision,
              credit_granted: coins,
              decision_note: noteInput.value.trim(),
              override_plan_id: overridePlanId,
            }),
          });
          const effectivePlan = overridePlanId || r.plan_id;
          const msg =
            decision === "approved"
              ? `Approved ${effectivePlan} for ${r.user_email}`
              : decision === "converted"
                ? `Converted receipt to +${coins} wallet coins for ${r.user_email}`
                : `Rejected receipt ${r.reference}`;
          showToast(msg);
          await loadAll();
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      };

      if (approveBtn) approveBtn.addEventListener("click", () => handleDecision("approved", approveBtn));
      if (approve15Btn) approve15Btn.addEventListener("click", () => handleDecision("approved", approve15Btn, "pass-15"));
      if (convertBtn) convertBtn.addEventListener("click", () => handleDecision("converted", convertBtn));
      rejectBtn.addEventListener("click", () => handleDecision("rejected", rejectBtn));
    }

    tbody.appendChild(tr);
  }
}

document.getElementById("sim-webhook-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("sim-submit-btn");
  const resultEl = document.getElementById("sim-result");
  const email = (document.getElementById("sim-email")?.value || "").trim();
  const amount = Number(document.getElementById("sim-amount")?.value);
  const currency = (document.getElementById("sim-currency")?.value || "MYR").trim().toUpperCase();
  const message = (document.getElementById("sim-message")?.value || "").trim();
  const external_id = (document.getElementById("sim-tx-id")?.value || "").trim();

  if (btn) btn.disabled = true;
  try {
    const resp = await api("/api/payments", {
      method: "POST",
      body: JSON.stringify({
        action: "simulate_webhook",
        supporter_email: email,
        amount,
        currency,
        message,
        external_id: external_id || undefined,
      }),
    });
    const status = resp?.result?.status || "done";
    showToast(`Webhook test: ${status}`);
    if (resultEl) {
      resultEl.textContent = JSON.stringify(resp, null, 2);
      resultEl.classList.remove("hidden");
    }
    await loadAll();
  } catch (err) {
    showToast(err.message || "Simulation failed", true);
    if (resultEl) {
      resultEl.textContent = JSON.stringify({ error: err.message }, null, 2);
      resultEl.classList.remove("hidden");
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

const MAX_MODEL_FALLBACKS = 10;

function renderModels() {
  const tbody = $("models-tbody");
  tbody.innerHTML = "";
  if (state.models.length === 0) {
    tbody.innerHTML = `<tr><td colspan="10" class="empty-cell">No models configured. Click "+ Add Model".</td></tr>`;
    return;
  }

  state.models.forEach((m, idx) => {
    if (!Array.isArray(m.fallbacks)) m.fallbacks = [];
    const fbCount = m.fallbacks.length;
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><input type="text" class="input mono" data-field="id" value="${escapeAttr(m.id)}" placeholder="provider/model-id" /></td>
      <td><input type="text" class="input" data-field="display_name" value="${escapeAttr(m.display_name || m.label || "")}" placeholder="e.g. DeepSeek V3 (Fast)" /></td>
      <td><input type="text" class="input" data-field="description" maxlength="140" value="${escapeAttr(m.description || "")}" placeholder="Short blurb in /model" /></td>
      <td><input type="url" class="input mono" data-field="base_url" value="${escapeAttr(m.base_url || "")}" placeholder="https://api.deepseek.com/v1" autocomplete="off" /></td>
      <td>
        <input type="password" class="input mono" data-field="api_key" value="" autocomplete="new-password"
          placeholder="${m.has_api_key && !m.clear_api_key ? escapeAttr(m.api_key_masked || "saved") + " (saved)" : "blank = global key"}" />
        ${m.has_api_key ? `<button type="button" class="btn btn-sm btn-danger-ghost" data-clear-key="${idx}">${m.clear_api_key ? "Will clear" : "Clear key"}</button>` : ""}
      </td>
      <td>
        <button type="button" class="btn btn-sm ${fbCount > 0 ? "btn-secondary" : "btn-ghost"}" data-toggle-fallbacks="${idx}">
          ${m._fallbacksOpen ? "▾" : "▸"} ${fbCount}/${MAX_MODEL_FALLBACKS}
        </button>
      </td>
      <td><input type="number" min="1000" step="1000" class="input mono" style="width:105px;" data-field="context_window" value="${Number(m.context_window) || 128000}" /></td>
      <td><input type="number" min="0" step="0.1" class="input mono" style="width:72px;" data-field="token_multiplier" value="${Number(m.token_multiplier ?? 1)}" /></td>
      <td style="text-align:center;"><input type="checkbox" data-field="paid_only" ${m.paid_only ? "checked" : ""} aria-label="Paid only" /></td>
      <td class="col-actions"><button type="button" class="btn btn-sm btn-danger-ghost" data-remove="${idx}">Remove</button></td>
    `;

    tr.querySelectorAll("input").forEach((inp) => {
      const eventName = inp.type === "checkbox" ? "change" : "input";
      inp.addEventListener(eventName, () => {
        const field = inp.dataset.field;
        if (field === "context_window") {
          state.models[idx][field] = Number(inp.value) || 128000;
        } else if (field === "token_multiplier") {
          const v = Number(inp.value);
          state.models[idx][field] = Number.isFinite(v) && v >= 0 ? v : 1;
        } else if (field === "paid_only") {
          state.models[idx][field] = Boolean(inp.checked);
        } else if (field === "display_name") {
          state.models[idx].display_name = inp.value;
          state.models[idx].label = inp.value.trim() || state.models[idx].id;
        } else {
          state.models[idx][field] = inp.value;
        }
      });
    });

    const clearBtn = tr.querySelector("[data-clear-key]");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        state.models[idx].clear_api_key = !state.models[idx].clear_api_key;
        renderModels();
      });
    }

    tr.querySelector("[data-toggle-fallbacks]").addEventListener("click", () => {
      state.models[idx]._fallbacksOpen = !state.models[idx]._fallbacksOpen;
      renderModels();
    });

    tr.querySelector(`[data-remove]`).addEventListener("click", () => {
      state.models.splice(idx, 1);
      renderModels();
    });

    tbody.appendChild(tr);

    if (m._fallbacksOpen) {
      const fbTr = document.createElement("tr");
      fbTr.className = "fallbacks-row";
      const fbRowsHtml = m.fallbacks.length === 0
        ? `<div class="fallbacks-empty">No fallbacks configured. Any upstream error on the primary model will fail immediately until you add fallbacks below.</div>`
        : m.fallbacks.map((fb, fbIdx) => `
            <div class="fallback-item" data-fb-idx="${fbIdx}">
              <span class="fallback-order mono">#${fbIdx + 1}</span>
              <div class="fallback-move">
                <button type="button" class="btn btn-sm btn-ghost" data-fb-up="${fbIdx}" ${fbIdx === 0 ? "disabled" : ""} title="Move up">↑</button>
                <button type="button" class="btn btn-sm btn-ghost" data-fb-down="${fbIdx}" ${fbIdx === m.fallbacks.length - 1 ? "disabled" : ""} title="Move down">↓</button>
              </div>
              <input type="text" class="input mono" data-fb-field="model" value="${escapeAttr(fb.model || "")}" placeholder="Fallback model ID (e.g. openai/gpt-4o-mini)" />
              <input type="url" class="input mono" data-fb-field="base_url" value="${escapeAttr(fb.base_url || "")}" placeholder="Base URL (blank = global)" autocomplete="off" />
              <div class="fallback-key-wrap">
                <input type="password" class="input mono" data-fb-field="api_key" value="${escapeAttr(fb.api_key || "")}" autocomplete="new-password"
                  placeholder="${fb.has_api_key && !fb.clear_api_key ? escapeAttr(fb.api_key_masked || "saved") + " (saved)" : "API Key (blank = global)"}" />
                ${fb.has_api_key ? `<button type="button" class="btn btn-sm btn-danger-ghost" data-fb-clear-key="${fbIdx}">${fb.clear_api_key ? "Will clear" : "Clear"}</button>` : ""}
              </div>
              <button type="button" class="btn btn-sm btn-danger-ghost" data-fb-remove="${fbIdx}">Remove</button>
            </div>
          `).join("");

      fbTr.innerHTML = `
        <td colspan="10">
          <div class="fallbacks-box">
            <div class="fallbacks-head">
              <div>
                <strong>Fallback Chain for <code>${escapeHtml(m.id || "new model")}</code></strong>
                <span class="hint">Tried in order (30s timeout each) on any upstream error before streaming starts. Max ${MAX_MODEL_FALLBACKS}.</span>
              </div>
              <button type="button" class="btn btn-sm btn-secondary" data-fb-add="${idx}" ${m.fallbacks.length >= MAX_MODEL_FALLBACKS ? "disabled" : ""}>
                ${m.fallbacks.length >= MAX_MODEL_FALLBACKS ? "Max 10 Reached" : "+ Add Fallback"}
              </button>
            </div>
            <div class="fallbacks-list">${fbRowsHtml}</div>
          </div>
        </td>
      `;

      fbTr.querySelectorAll(".fallback-item").forEach((item) => {
        const fbIdx = Number(item.dataset.fbIdx);
        item.querySelectorAll("input[data-fb-field]").forEach((inp) => {
          inp.addEventListener("input", () => {
            state.models[idx].fallbacks[fbIdx][inp.dataset.fbField] = inp.value;
          });
        });
      });

      fbTr.querySelectorAll("[data-fb-up]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const fbIdx = Number(btn.dataset.fbUp);
          if (fbIdx <= 0) return;
          const arr = state.models[idx].fallbacks;
          [arr[fbIdx - 1], arr[fbIdx]] = [arr[fbIdx], arr[fbIdx - 1]];
          renderModels();
        });
      });

      fbTr.querySelectorAll("[data-fb-down]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const fbIdx = Number(btn.dataset.fbDown);
          const arr = state.models[idx].fallbacks;
          if (fbIdx >= arr.length - 1) return;
          [arr[fbIdx], arr[fbIdx + 1]] = [arr[fbIdx + 1], arr[fbIdx]];
          renderModels();
        });
      });

      fbTr.querySelectorAll("[data-fb-clear-key]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const fbIdx = Number(btn.dataset.fbClearKey);
          state.models[idx].fallbacks[fbIdx].clear_api_key = !state.models[idx].fallbacks[fbIdx].clear_api_key;
          renderModels();
        });
      });

      fbTr.querySelectorAll("[data-fb-remove]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const fbIdx = Number(btn.dataset.fbRemove);
          state.models[idx].fallbacks.splice(fbIdx, 1);
          renderModels();
        });
      });

      fbTr.querySelector("[data-fb-add]").addEventListener("click", () => {
        if (state.models[idx].fallbacks.length >= MAX_MODEL_FALLBACKS) return;
        state.models[idx].fallbacks.push({ model: "", base_url: "", api_key: "" });
        renderModels();
      });

      tbody.appendChild(fbTr);
    }
  });
}

function renderUsers() {
  const tbody = $("users-tbody");
  const q = ($("user-search").value || "").trim().toLowerCase();
  const list = state.users.filter(
    (u) => !q || u.email.toLowerCase().includes(q) || u.id.toLowerCase().includes(q),
  );

  $("metric-users").textContent = String(state.users.length);

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">${
      state.users.length === 0 ? "No registered users yet." : "No matching users."
    }</td></tr>`;
    return;
  }

  tbody.innerHTML = "";
  for (const u of list) {
    const legacyBalVal = u.balance === null ? 6 : u.balance;
    const walletVal = u.wallet_credit ?? 0;
    const tierBadge = u.banned
      ? `<span class="badge badge-banned">Banned</span>`
      : u.is_ultra
        ? `<span class="badge badge-active" style="background:rgba(168,85,247,0.18);color:#c084fc;border-color:rgba(168,85,247,0.4);">ULTRA</span>`
        : u.is_paid
          ? `<span class="badge badge-active">PAID</span>`
          : `<span class="badge badge-zero">FREE</span>`;
    const activeUntil = u.is_ultra ? (u.ultra_until || u.paid_until) : u.paid_until;
    const passInfo = u.is_paid && activeUntil
      ? `${u.is_ultra ? "Ultra" : "Paid"} until ${fmtShortDate(activeUntil)}`
      : "No active pass";
    const activeModelInfo = u.active_model
      ? `<div class="mono">${escapeHtml(u.active_model)}</div><div class="hint">${fmtMinsLeft(u.pass_expires_at)}</div>`
      : `<span class="hint">—</span>`;
    const quotaWallet = Number(u.quota_wallet ?? 0);
    const passRem = Number(u.pass_quota_remaining ?? 0);
    const passTot = Number(u.pass_quota_total ?? 0);
    const totalTokens = Number(u.total_tokens_used || 0);
    const fmtTok = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n));
    const bundleInfo = u.is_paid && passTot > 0 ? `Pass: ${fmtTok(passRem)}/${fmtTok(passTot)} · ` : "";
    const walletInfo = `${bundleInfo}Wallet: ${fmtTok(quotaWallet)} u`;
    const totalTokenInfo = `${fmtTok(totalTokens)} lifetime`;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>
        <div class="user-email">${escapeHtml(u.email)}</div>
        <div class="user-id">${escapeHtml(u.id)}</div>
      </td>
      <td>
        <div>${tierBadge}</div>
        <div class="hint">${escapeHtml(passInfo)}</div>
        <div class="row-actions" style="margin-top:4px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm btn-ghost" data-pass-days="15" data-pass-tier="paid">+15d</button>
          <button type="button" class="btn btn-sm btn-ghost" data-pass-days="30" data-pass-tier="paid">+30d</button>
          <button type="button" class="btn btn-sm btn-ghost" data-pass-days="30" data-pass-tier="ultra" style="color:#c084fc;border-color:rgba(168,85,247,0.35);">+30d Ultra</button>
          ${u.is_paid ? `<button type="button" class="btn btn-sm btn-danger-ghost" data-pass-days="0" data-pass-tier="paid">Revoke</button>` : ""}
        </div>
        <div class="row-actions" style="margin-top:6px;gap:4px;flex-wrap:wrap;">
          <input type="number" min="1" step="1" value="7" class="input mono" data-custom-pass-val style="width:58px;height:28px;padding:0 6px;font-size:12px;" title="Custom duration" />
          <select class="input" data-custom-pass-unit style="height:28px;padding:0 6px;font-size:12px;width:auto;">
            <option value="hours">hrs</option>
            <option value="days" selected>days</option>
            <option value="weeks">wks</option>
            <option value="months">mos</option>
          </select>
          <select class="input" data-custom-pass-tier style="height:28px;padding:0 6px;font-size:12px;width:auto;" title="Pass tier">
            <option value="paid" selected>Paid</option>
            <option value="ultra">Ultra</option>
          </select>
          <select class="input" data-custom-pass-mode style="height:28px;padding:0 6px;font-size:12px;width:auto;" title="Add to existing pass or set from now">
            <option value="add" selected>Add</option>
            <option value="set">Set</option>
          </select>
          <button type="button" class="btn btn-sm btn-secondary" data-custom-pass-apply>Grant</button>
        </div>
      </td>
      <td>
        <div class="credits-cell" style="margin-bottom:4px;">
          <span class="hint" style="width:42px;">Bal</span>
          <input type="number" min="0" step="1" class="input mono credits-input" data-balance value="${legacyBalVal}" />
        </div>
        <div class="credits-cell">
          <span class="hint" style="width:42px;">Coins</span>
          <input type="number" min="0" step="1" class="input mono credits-input" data-wallet value="${walletVal}" />
        </div>
        <div class="hint mono" style="margin-top:4px;">${escapeHtml(walletInfo)} · ${escapeHtml(totalTokenInfo)}</div>
      </td>
      <td>${activeModelInfo}</td>
      <td class="col-actions">
        <div class="row-actions">
          <button type="button" class="btn btn-sm btn-primary" data-save-user>Save</button>
          <button type="button" class="btn btn-sm ${u.banned ? "btn-secondary" : "btn-danger-ghost"}" data-ban>
            ${u.banned ? "Unban" : "Ban"}
          </button>
          <button type="button" class="btn btn-sm btn-danger-ghost" data-delete-user title="Permanently delete user">Delete</button>
        </div>
      </td>
    `;

    const balInput = tr.querySelector("[data-balance]");
    const walletInput = tr.querySelector("[data-wallet]");
    const saveBtn = tr.querySelector("[data-save-user]");
    const banBtn = tr.querySelector("[data-ban]");
    const delBtn = tr.querySelector("[data-delete-user]");

    tr.querySelectorAll("[data-pass-days]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const days = Number(btn.dataset.passDays);
        const tier = btn.dataset.passTier === "ultra" ? "ultra" : "paid";
        const tierLabel = tier === "ultra" ? "Ultra" : "Paid";
        btn.disabled = true;
        try {
          const res = await api("/api/users", {
            method: "POST",
            body: JSON.stringify({ action: "set_pass", user_id: u.id, days, tier }),
          });
          if (days > 0 && res?.email && !res.email.ok) {
            showToast(`Granted +${days}d ${tierLabel} pass to ${u.email}, but email not sent: ${res.email.error || "unknown error"}`, true);
          } else {
            showToast(days > 0 ? `Granted +${days}d ${tierLabel} pass to ${u.email}` : `Revoked pass for ${u.email}`);
          }
          await loadAll();
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      });
    });

    const customApplyBtn = tr.querySelector("[data-custom-pass-apply]");
    customApplyBtn.addEventListener("click", async () => {
      const val = Number(tr.querySelector("[data-custom-pass-val]").value);
      const unit = tr.querySelector("[data-custom-pass-unit]").value;
      const tier = tr.querySelector("[data-custom-pass-tier]").value === "ultra" ? "ultra" : "paid";
      const tierLabel = tier === "ultra" ? "Ultra" : "Paid";
      const mode = tr.querySelector("[data-custom-pass-mode]").value;
      if (!Number.isFinite(val) || val <= 0) {
        showToast("Enter a positive duration.", true);
        return;
      }
      customApplyBtn.disabled = true;
      try {
        const res = await api("/api/users", {
          method: "POST",
          body: JSON.stringify({
            action: "set_pass",
            user_id: u.id,
            duration_value: val,
            duration_unit: unit,
            tier,
            mode,
          }),
        });
        if (res?.email && !res.email.ok) {
          showToast(`Granted ${mode === "add" ? "+" : ""}${val} ${unit} ${tierLabel} pass, but email not sent: ${res.email.error || "unknown error"}`, true);
        } else {
          showToast(`Granted ${mode === "add" ? "+" : ""}${val} ${unit} ${tierLabel} pass to ${u.email}`);
        }
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
        customApplyBtn.disabled = false;
      }
    });

    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      try {
        await api("/api/users", {
          method: "POST",
          body: JSON.stringify({
            action: "update_credits",
            user_id: u.id,
            balance: Number(balInput.value) || 0,
            wallet_credit: Number(walletInput.value) || 0,
          }),
        });
        u.balance = Number(balInput.value) || 0;
        u.wallet_credit = Number(walletInput.value) || 0;
        showToast(`Updated credits for ${u.email}`);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        saveBtn.disabled = false;
      }
    });

    banBtn.addEventListener("click", async () => {
      const nextBanned = !u.banned;
      banBtn.disabled = true;
      try {
        await api("/api/users", {
          method: "POST",
          body: JSON.stringify({
            action: "set_ban",
            user_id: u.id,
            banned: nextBanned,
          }),
        });
        u.banned = nextBanned;
        renderUsers();
        showToast(nextBanned ? `Banned ${u.email}` : `Unbanned ${u.email}`);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        banBtn.disabled = false;
      }
    });

    delBtn.addEventListener("click", async () => {
      if (!confirm(`Permanently delete ${u.email} (${u.id})? This cannot be undone.`)) return;
      delBtn.disabled = true;
      try {
        await api("/api/users", {
          method: "POST",
          body: JSON.stringify({ action: "delete_user", user_id: u.id }),
        });
        state.users = state.users.filter((x) => x.id !== u.id);
        renderUsers();
        showToast(`Deleted ${u.email}`);
      } catch (err) {
        showToast(err.message, true);
        delBtn.disabled = false;
      }
    });

    tbody.appendChild(tr);
  }
}

function renderDevices(devices) {
  const tbody = $("devices-tbody");
  if (!devices || devices.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">No device login sessions recorded.</td></tr>`;
    return;
  }
  tbody.innerHTML = "";
  for (const d of devices) {
    const expired = d.expires_at && Date.parse(d.expires_at) <= Date.now();
    const effectiveStatus = d.status === "pending" && expired ? "expired" : d.status;
    const badgeClass =
      effectiveStatus === "approved" || effectiveStatus === "consumed"
        ? "badge-active"
        : effectiveStatus === "denied"
          ? "badge-banned"
          : "badge-zero";

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td class="mono">${escapeHtml(d.user_code)}</td>
      <td><span class="badge ${badgeClass}">${escapeHtml(effectiveStatus)}</span></td>
      <td>${escapeHtml(d.user_email || "—")}</td>
      <td class="mono">${Number(d.poll_count) || 0}</td>
      <td class="mono">${d.expires_at ? new Date(d.expires_at).toLocaleString() : "—"}</td>
      <td class="col-actions">
        ${
          effectiveStatus === "pending"
            ? `<button type="button" class="btn btn-sm btn-danger-ghost" data-deny>Deny</button>`
            : `<span class="hint">—</span>`
        }
      </td>
    `;
    const denyBtn = tr.querySelector("[data-deny]");
    if (denyBtn) {
      denyBtn.addEventListener("click", async () => {
        denyBtn.disabled = true;
        try {
          await api("/api/devices", {
            method: "POST",
            body: JSON.stringify({ action: "deny", user_code: d.user_code }),
          });
          showToast(`Denied code ${d.user_code}`);
          loadAll();
        } catch (err) {
          showToast(err.message, true);
          denyBtn.disabled = false;
        }
      });
    }
    tbody.appendChild(tr);
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/'/g, "&#39;");
}

const DIAG_GROUP_LABELS = {
  config: "Configuration",
  database: "Supabase database",
  storage: "Supabase storage",
  functions: "Edge Functions",
  cache: "Upstash Redis",
  email: "Resend email",
  ai: "AI provider",
};

const DIAG_STATUS_BADGE = {
  pass: "badge badge-ok",
  warn: "badge badge-warn",
  fail: "badge badge-danger",
  skip: "badge badge-muted",
};

function renderDiagnostics(payload) {
  const tbody = $("diagnostics-tbody");
  const summaryEl = $("diag-summary");
  if (!tbody) return;

  const checks = Array.isArray(payload?.checks) ? payload.checks : [];
  const summary = payload?.summary || {};

  if (summaryEl) {
    summaryEl.classList.remove("hidden");
    summaryEl.innerHTML = `
      <span class="${summary.fail > 0 ? "badge badge-danger" : summary.warn > 0 ? "badge badge-warn" : "badge badge-ok"}">
        ${summary.fail > 0 ? "ACTION NEEDED" : summary.warn > 0 ? "DEGRADED" : "ALL GOOD"}
      </span>
      <span class="hint">
        ${Number(summary.pass) || 0} passed · ${Number(summary.warn) || 0} warnings ·
        ${Number(summary.fail) || 0} failed · ${Number(summary.skip) || 0} skipped —
        ${payload?.checked_at ? new Date(payload.checked_at).toLocaleTimeString() : ""}
      </span>
    `;
  }

  tbody.innerHTML = "";
  if (checks.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">No checks were run.</td></tr>`;
    return;
  }

  let currentGroup = null;
  for (const c of checks) {
    if (c.group !== currentGroup) {
      currentGroup = c.group;
      const groupTr = document.createElement("tr");
      groupTr.className = "diag-group-row";
      const groupTd = document.createElement("td");
      groupTd.colSpan = 4;
      groupTd.textContent = DIAG_GROUP_LABELS[c.group] || c.group || "Other";
      groupTr.appendChild(groupTd);
      tbody.appendChild(groupTr);
    }

    const tr = document.createElement("tr");

    const tdLabel = document.createElement("td");
    tdLabel.textContent = c.label || c.id || "—";

    const tdStatus = document.createElement("td");
    tdStatus.className = "col-num";
    const pill = document.createElement("span");
    pill.className = DIAG_STATUS_BADGE[c.status] || "badge badge-muted";
    pill.textContent = String(c.status || "unknown").toUpperCase();
    tdStatus.appendChild(pill);

    const tdDetail = document.createElement("td");
    tdDetail.className = "diag-detail";
    tdDetail.textContent = c.detail || "—";
    if (c.hint) {
      const hint = document.createElement("div");
      hint.className = "diag-hint";
      hint.textContent = c.hint;
      tdDetail.appendChild(hint);
    }

    const tdLatency = document.createElement("td");
    tdLatency.className = "col-num diag-latency";
    tdLatency.textContent = Number.isFinite(c.latency_ms) ? `${c.latency_ms} ms` : "—";

    tr.append(tdLabel, tdStatus, tdDetail, tdLatency);
    tbody.appendChild(tr);
  }
}

async function runDiagnostics() {
  const btn = $("run-diagnostics-btn");
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = "Running…";
  $("diagnostics-tbody").innerHTML =
    `<tr><td colspan="4" class="empty-cell">Probing Supabase, Redis, Resend and the AI provider…</td></tr>`;
  $("diag-summary").classList.add("hidden");

  const payload = {};
  const overrides = {
    llm_base_url: $("diag-llm-base-url")?.value.trim(),
    llm_api_key: $("diag-llm-api-key")?.value.trim(),
    redis_url: $("diag-redis-url")?.value.trim(),
    redis_token: $("diag-redis-token")?.value.trim(),
    resend_api_key: $("diag-resend-key")?.value.trim(),
    email_test_to: $("diag-email-to")?.value.trim(),
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v) payload[k] = v;
  }

  try {
    const res = await api("/api/diagnostics", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    renderDiagnostics(res);
    if (res?.summary?.fail > 0) {
      showToast(`${res.summary.fail} check(s) failed — see Diagnostics`, true);
    } else if (res?.summary?.warn > 0) {
      showToast(`Diagnostics finished with ${res.summary.warn} warning(s)`);
    } else {
      showToast("All connectivity checks passed");
    }
  } catch (err) {
    $("diag-summary").classList.add("hidden");
    $("diagnostics-tbody").innerHTML = "";
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "empty-cell";
    td.textContent = `Diagnostics failed: ${err.message}`;
    tr.appendChild(td);
    $("diagnostics-tbody").appendChild(tr);
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Run All Checks";
  }
}

async function loadAll() {
  setGlobalError(null);
  try {
    const [settings, usersRes, devicesRes, paymentsRes, codesRes, waitlistRes, sponsorsRes] = await Promise.all([
      api("/api/settings"),
      api("/api/users"),
      api("/api/devices").catch(() => ({ devices: [] })),
      api("/api/payments").catch(() => ({ requests: [], pending_count: 0 })),
      api("/api/codes").catch(() => ({ codes: [] })),
      api("/api/waitlist").catch(() => ({ entries: [] })),
      api("/api/sponsors").catch(() => ({ sponsors: [], pending_count: 0 })),
    ]);
    renderSettings(settings);
    state.users = usersRes.users || [];
    renderUsers();
    renderDevices(devicesRes.devices || []);
    renderPayments(paymentsRes.requests || [], paymentsRes.pending_count || 0);
    const kpi = paymentsRes.financial_kpis;
    if (kpi) {
      const revEl = $("metric-rev-30d");
      const cogsEl = $("metric-cogs-30d");
      const marginEl = $("metric-margin-30d");
      const unitsEl = $("metric-units-30d");
      if (revEl) revEl.textContent = `RM ${Number(kpi.gross_revenue_myr || 0).toFixed(2)}`;
      if (cogsEl) {
        cogsEl.textContent = `RM ${Number(kpi.est_cogs_myr || 0).toFixed(2)} ($${Number(kpi.est_cogs_usd || 0).toFixed(2)})`;
      }
      if (marginEl) {
        const m = Number(kpi.est_gross_margin_pct ?? 0);
        marginEl.textContent = `${m.toFixed(1)}%`;
        marginEl.style.color = m >= 50 ? "var(--ok, #22c55e)" : m >= 0 ? "var(--warn, #f59e0b)" : "var(--danger, #ef4444)";
      }
      if (unitsEl) {
        const u = Number(kpi.total_units_30d || 0);
        unitsEl.textContent = u >= 1_000_000 ? `${(u / 1_000_000).toFixed(2)}M` : u.toLocaleString("en-US");
      }
    }
    renderCodes(codesRes.codes || []);
    renderWaitlist(waitlistRes.entries || []);
    renderSponsors(sponsorsRes.sponsors || []);
  } catch (err) {
    setGlobalError(
      `Failed to load Supabase data: ${err.message}. Make sure the latest Supabase migrations are applied and SUPABASE_SERVICE_ROLE_KEY is set in Vercel.`,
    );
  }
}

// Event bindings
$("ai-enabled-toggle").addEventListener("change", async (e) => {
  const ai_enabled = e.target.checked;
  try {
    const updated = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({ ai_enabled }),
    });
    renderSettings(updated);
    showToast(ai_enabled ? "AI is now ONLINE" : "AI is now PAUSED");
  } catch (err) {
    e.target.checked = !ai_enabled;
    showToast(err.message, true);
  }
});

async function setCaptchaEnabled(captcha_enabled) {
  const toggle = $("captcha-enabled-toggle");
  const btn = $("reenable-captcha-btn");
  if (toggle) toggle.disabled = true;
  if (btn) btn.disabled = true;
  try {
    const updated = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({ captcha_enabled }),
    });
    renderSettings(updated);
    showToast(
      captcha_enabled
        ? "Website CAPTCHA is now ENABLED"
        : "Website CAPTCHA is now DISABLED (testing mode)",
    );
  } catch (err) {
    if (toggle) toggle.checked = !captcha_enabled;
    showToast(err.message, true);
  } finally {
    if (toggle) toggle.disabled = false;
    if (btn) btn.disabled = false;
  }
}

$("captcha-enabled-toggle")?.addEventListener("change", (e) => {
  setCaptchaEnabled(e.target.checked);
});

$("reenable-captcha-btn")?.addEventListener("click", () => {
  setCaptchaEnabled(true);
});

$("save-provider-btn").addEventListener("click", async () => {
  const btn = $("save-provider-btn");
  btn.disabled = true;
  try {
    const payload = {
      llm_base_url: $("llm-base-url").value.trim(),
      llm_default_model: $("llm-default-model").value.trim(),
      free_starter_quota: Math.max(0, Math.floor(Number($("free-starter-quota").value) || 0)),
      pass_15_quota: Math.max(0, Math.floor(Number($("pass-15-quota").value) || 0)),
      pass_30_quota: Math.max(0, Math.floor(Number($("pass-30-quota").value) || 0)),
      ultra_30_quota: Math.max(0, Math.floor(Number($("ultra-30-quota").value) || 0)),
      coin_quota_units: Math.max(1, Math.floor(Number($("coin-quota-units").value) || 250000)),
      default_token_multiplier: Math.max(0, Number($("default-token-multiplier").value) || 1),
      free_rpm: Number($("free-rpm").value),
      paid_rpm: Number($("paid-rpm").value),
      free_burst_10s: Number($("free-burst-10s").value),
      paid_burst_10s: Number($("paid-burst-10s").value),
      free_tpm: Number($("free-tpm").value),
      paid_tpm: Number($("paid-tpm").value),
      free_max_concurrency: Number($("free-max-concurrency").value),
      paid_max_concurrency: Number($("paid-max-concurrency").value),
      free_max_input_tokens: Number($("free-max-input-tokens").value),
      paid_max_input_tokens: Number($("paid-max-input-tokens").value),
      free_max_output_tokens: Number($("free-max-output-tokens").value),
      paid_max_output_tokens: Number($("paid-max-output-tokens").value),
      ip_chat_rpm: Number($("ip-chat-rpm").value),
      global_chat_rpm: Number($("global-chat-rpm").value),
      global_daily_token_limit: Number($("global-daily-token-limit").value),
      payment_link: $("payment-link").value.trim(),
      topup_paused: $("topup-paused").checked,
      referral_enabled: $("referral-enabled").checked,
      referral_inviter_coins: Number($("referral-inviter-coins").value) || 0,
      referral_invitee_coins: Number($("referral-invitee-coins").value) || 0,
      pass_15_coin_cost: Math.max(1, Math.floor(Number($("pass-15-coin-cost").value) || 15)),
      pass_30_coin_cost: Math.max(1, Math.floor(Number($("pass-30-coin-cost").value) || 29)),
    };
    const typedKey = $("llm-api-key").value.trim();
    if (typedKey) payload.llm_api_key = typedKey;

    const updated = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    renderSettings(updated);
    showToast("Provider & billing settings saved");
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$("clear-key-btn").addEventListener("click", async () => {
  if (!confirm("Clear the stored LLM API key? Chat will fall back to Supabase env secret (or stop if unset).")) {
    return;
  }
  try {
    const updated = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({ clear_api_key: true }),
    });
    renderSettings(updated);
    showToast("Stored API key cleared");
  } catch (err) {
    showToast(err.message, true);
  }
});

$("toggle-key-vis").addEventListener("click", () => {
  const inp = $("llm-api-key");
  const isPass = inp.type === "password";
  inp.type = isPass ? "text" : "password";
  $("toggle-key-vis").textContent = isPass ? "Hide" : "Show";
});

$("test-llm-btn").addEventListener("click", async () => {
  const btn = $("test-llm-btn");
  const box = $("test-result");
  btn.disabled = true;
  box.className = "inline-status";
  box.textContent = "Testing provider connection…";
  box.classList.remove("hidden");
  try {
    const res = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({
        action: "test_llm",
        llm_base_url: $("llm-base-url").value.trim(),
        llm_api_key: $("llm-api-key").value.trim() || undefined,
      }),
    });
    if (res.ok) {
      box.className = "inline-status ok";
      box.textContent = `Connected (HTTP ${res.status}, ${res.latency_ms} ms).`;
    } else {
      box.className = "inline-status err";
      box.textContent = `Connection failed${res.status ? ` (HTTP ${res.status})` : ""}: ${res.error}`;
    }
  } catch (err) {
    box.className = "inline-status err";
    box.textContent = `Test error: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

document.querySelectorAll(".preset-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("llm-base-url").value = btn.dataset.url;
    $("llm-default-model").value = btn.dataset.model;
    showToast(`Applied ${btn.textContent} preset (click Save Settings)`);
  });
});

$("add-model-btn").addEventListener("click", () => {
  state.models.push({ id: "", label: "", context_window: 128000, token_multiplier: 1, paid_only: false, fallbacks: [] });
  renderModels();
});

$("save-models-btn").addEventListener("click", async () => {
  const btn = $("save-models-btn");
  btn.disabled = true;
  try {
    const updated = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({
        models: state.models.map(({ has_api_key, api_key_masked, _fallbacksOpen, fallbacks, ...m }) => ({
          ...m,
          label: (m.display_name || "").trim() || m.label || m.id,
          fallbacks: (Array.isArray(fallbacks) ? fallbacks : [])
            .slice(0, MAX_MODEL_FALLBACKS)
            .map(({ has_api_key: _h, api_key_masked: _m, ...fb }) => fb),
        })),
      }),
    });
    renderSettings(updated);
    showToast("Model catalog saved");
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$("user-search").addEventListener("input", renderUsers);

$("toggle-create-user-btn").addEventListener("click", () => {
  $("create-user-form").classList.toggle("hidden");
});

$("create-user-submit").addEventListener("click", async () => {
  const btn = $("create-user-submit");
  btn.disabled = true;
  try {
    await api("/api/users", {
      method: "POST",
      body: JSON.stringify({
        action: "create_user",
        email: $("new-user-email").value.trim(),
        password: $("new-user-password").value,
        plan: $("new-user-plan").value,
        balance: Number($("new-user-credits").value) || 0,
      }),
    });
    $("new-user-email").value = "";
    $("new-user-password").value = "";
    $("create-user-form").classList.add("hidden");
    showToast("User created");
    await loadAll();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$("purge-devices-btn").addEventListener("click", async () => {
  try {
    await api("/api/devices", {
      method: "POST",
      body: JSON.stringify({ action: "purge_expired" }),
    });
    showToast("Expired device codes cleaned");
    await loadAll();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("run-diagnostics-btn")?.addEventListener("click", runDiagnostics);

$("refresh-btn").addEventListener("click", loadAll);

$("lock-btn").addEventListener("click", async () => {
  try {
    await api("/api/auth", {
      method: "POST",
      body: JSON.stringify({ action: "logout" }),
    });
  } catch {
    // ignore logout network error
  }
  showAuthGate("");
});

$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("auth-submit-btn");
  const input = $("auth-passphrase");
  const passphrase = input.value.trim();
  if (!passphrase) return;
  btn.disabled = true;
  $("auth-error").classList.add("hidden");
  try {
    await api("/api/auth", {
      method: "POST",
      body: JSON.stringify({ passphrase }),
    });
    input.value = "";
    showConsole();
    await loadAll();
  } catch (err) {
    showAuthGate(err.message || "Invalid passphrase.");
  } finally {
    btn.disabled = false;
  }
});

async function bootAuth() {
  try {
    const status = await api("/api/auth");
    if (!status.configured) {
      showAuthGate("ADMIN_PASSPHRASE is not configured in Vercel Project Settings.");
      return;
    }
    if (status.authenticated) {
      showConsole();
      await loadAll();
    } else {
      showAuthGate("");
    }
  } catch (err) {
    showAuthGate(err.message || "Unable to verify session.");
  }
}

function renderCodes(codes) {
  const tbody = $("codes-tbody");
  if (!tbody) return;
  if (!Array.isArray(codes) || codes.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">No giveaway codes created yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = "";
  const now = Date.now();
  for (const c of codes) {
    const expired = c.expires_at && Date.parse(c.expires_at) <= now;
    const depleted = c.max_uses !== null && c.max_uses !== undefined && c.uses_count >= c.max_uses;
    let statusBadge = `<span class="badge badge-ok">Active</span>`;
    if (!c.is_active) statusBadge = `<span class="badge badge-muted">Paused</span>`;
    else if (expired) statusBadge = `<span class="badge badge-danger">Expired</span>`;
    else if (depleted) statusBadge = `<span class="badge badge-warn">Depleted</span>`;

    const rewardParts = [];
    if (c.coins > 0) rewardParts.push(`+${c.coins} Coins`);
    if (c.bonus_pass_days > 0) rewardParts.push(`+${c.bonus_pass_days}d Pass`);
    const usageText = c.max_uses ? `${c.uses_count} / ${c.max_uses}` : `${c.uses_count} / ∞`;
    const tierLabel = c.eligible_tier === "free" ? "Free only" : c.eligible_tier === "paid" ? "Paid only" : "Everyone";
    const expLabel = c.expires_at ? `Exp ${fmtShortDate(c.expires_at)}` : "No expiry";

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>
        <div class="mono" style="font-weight:700;">${escapeHtml(c.code)}</div>
        ${c.note ? `<div class="hint">${escapeHtml(c.note)}</div>` : ""}
      </td>
      <td class="mono">${escapeHtml(rewardParts.join(" · ") || "—")}</td>
      <td class="mono">${escapeHtml(usageText)} <span class="hint">(${c.per_user_limit}/user)</span></td>
      <td>
        <div>${escapeHtml(tierLabel)}</div>
        <div class="hint">${escapeHtml(expLabel)}</div>
      </td>
      <td>${statusBadge}</td>
      <td class="col-actions">
        <div class="row-actions">
          <button type="button" class="btn btn-sm btn-ghost" data-copy-code="${escapeHtml(c.code)}">Copy</button>
          <button type="button" class="btn btn-sm btn-secondary" data-toggle-code>${c.is_active ? "Pause" : "Resume"}</button>
          <button type="button" class="btn btn-sm btn-danger-ghost" data-delete-code>Delete</button>
        </div>
      </td>
    `;

    tr.querySelector("[data-copy-code]").addEventListener("click", async (e) => {
      try {
        await navigator.clipboard.writeText(c.code);
        e.currentTarget.textContent = "Copied";
        setTimeout(() => { e.currentTarget.textContent = "Copy"; }, 1200);
      } catch (_) {}
    });

    tr.querySelector("[data-toggle-code]").addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        await api("/api/codes", {
          method: "POST",
          body: JSON.stringify({ action: "toggle", id: c.id, is_active: !c.is_active }),
        });
        showToast(`${c.code} ${c.is_active ? "paused" : "resumed"}`);
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
        e.currentTarget.disabled = false;
      }
    });

    tr.querySelector("[data-delete-code]").addEventListener("click", async (e) => {
      if (!confirm(`Delete giveaway code ${c.code}?`)) return;
      e.currentTarget.disabled = true;
      try {
        await api("/api/codes", {
          method: "POST",
          body: JSON.stringify({ action: "delete", id: c.id }),
        });
        showToast(`Deleted ${c.code}`);
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
        e.currentTarget.disabled = false;
      }
    });

    tbody.appendChild(tr);
  }
}

$("create-code-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("create-code-btn");
  btn.disabled = true;
  try {
    const expiresRaw = $("code-expires").value.trim();
    const res = await api("/api/codes", {
      method: "POST",
      body: JSON.stringify({
        action: "create",
        code: $("code-input").value.trim(),
        coins: Number($("code-coins").value) || 0,
        bonus_pass_days: Number($("code-pass-days").value) || 0,
        max_uses: $("code-max-uses").value.trim() === "" ? null : Number($("code-max-uses").value),
        per_user_limit: Number($("code-per-user").value) || 1,
        eligible_tier: $("code-tier").value,
        expires_at: expiresRaw ? new Date(expiresRaw).toISOString() : null,
        note: $("code-note").value.trim(),
      }),
    });
    $("code-input").value = "";
    $("code-note").value = "";
    showToast(`Created code ${res.code?.code || ""}`);
    await loadAll();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$("refresh-codes-btn")?.addEventListener("click", () => loadAll());

function renderWaitlist(entries) {
  const tbody = $("waitlist-tbody");
  const badge = $("waitlist-count-badge");
  if (!tbody) return;

  const activeCount = entries.filter((e) => e.status === "active").length;
  if (badge) {
    badge.textContent = `${activeCount} active / ${entries.length} total`;
  }

  tbody.innerHTML = "";
  if (!entries.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "empty-cell";
    td.textContent = "No Windows App waitlist signups yet.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const entry of entries) {
    const tr = document.createElement("tr");

    const tdEmail = document.createElement("td");
    tdEmail.className = "mono";
    tdEmail.textContent = entry.email || "—";

    const tdStatus = document.createElement("td");
    const pill = document.createElement("span");
    const isActive = entry.status === "active";
    pill.className = isActive ? "badge badge-ok" : "badge badge-danger";
    pill.textContent = isActive ? "ACTIVE" : "CANCELLED";
    tdStatus.appendChild(pill);

    const tdSource = document.createElement("td");
    tdSource.textContent = entry.source || "web";

    const tdCreated = document.createElement("td");
    tdCreated.className = "mono";
    tdCreated.textContent = entry.created_at
      ? new Date(entry.created_at).toLocaleString()
      : "—";

    const tdActions = document.createElement("td");
    tdActions.className = "col-actions";

    const actionBtn = document.createElement("button");
    actionBtn.type = "button";
    actionBtn.className = isActive ? "btn btn-danger btn-sm" : "btn btn-secondary btn-sm";
    actionBtn.textContent = isActive ? "Cancel" : "Reactivate";
    actionBtn.addEventListener("click", async () => {
      actionBtn.disabled = true;
      try {
        await api("/api/waitlist", {
          method: "POST",
          body: JSON.stringify({
            id: entry.id,
            action: isActive ? "cancel" : "reactivate",
          }),
        });
        showToast(
          isActive
            ? `Cancelled waitlist entry for ${entry.email}`
            : `Reactivated waitlist entry for ${entry.email}`,
        );
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        actionBtn.disabled = false;
      }
    });
    tdActions.appendChild(actionBtn);

    tr.append(tdEmail, tdStatus, tdSource, tdCreated, tdActions);
    tbody.appendChild(tr);
  }
}

$("refresh-waitlist-btn")?.addEventListener("click", () => loadAll());

bootAuth();

// ── CLI Sponsors & Ads ─────────────────────────────────────────────────────
function renderSponsors(sponsors) {
  const tbody = $("sponsors-tbody");
  if (!tbody) return;
  if (!sponsors || sponsors.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">No CLI sponsor submissions yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = "";
  for (const s of sponsors) {
    const badgeClass =
      s.status === "active"
        ? "badge-active"
        : s.status === "rejected"
          ? "badge-banned"
          : "badge-zero";
    const receiptLink = s.receipt_url
      ? `<a href="${escapeAttr(s.receipt_url)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm btn-ghost">Receipt ↗</a>`
      : s.package_id === "house"
        ? `<span class="hint">House Promo</span>`
        : `<span class="hint">No receipt</span>`;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>
        <div style="display:flex;flex-direction:column;gap:5px;min-width:240px;">
          <div style="display:flex;gap:6px;">
            <input type="text" class="input" style="width:130px;font-weight:600;" data-sp-brand value="${escapeAttr(s.brand_name)}" maxlength="40" title="Brand name" />
            <input type="url" class="input mono" style="flex:1;" data-sp-url value="${escapeAttr(s.url)}" title="Target URL" />
          </div>
          <input type="text" class="input" data-sp-tagline value="${escapeAttr(s.tagline)}" maxlength="100" title="Tagline" />
          <div class="hint">${escapeHtml(s.contact_email || "")}</div>
        </div>
      </td>
      <td>
        <div><strong>${escapeHtml(s.package_id)}</strong> (${s.days || 7}d) · <span class="mono">RM ${Number(s.amount_myr || 0).toFixed(2)}</span></div>
        <div class="mono hint">${escapeHtml(s.reference || "—")}</div>
        <div style="margin-top:4px;">${receiptLink}</div>
      </td>
      <td>
        <span class="badge ${badgeClass}">${escapeHtml(s.status)}</span>
        <div class="hint">${Number(s.impressions || 0).toLocaleString()} views</div>
        ${s.ends_at ? `<div class="hint">Ends ${fmtShortDate(s.ends_at)}</div>` : ""}
      </td>
      <td class="col-actions">
        <div class="row-actions" style="flex-wrap:wrap;gap:6px;">
          ${
            s.status === "pending"
              ? `<button type="button" class="btn btn-sm btn-primary" data-sp-approve>Approve &amp; Go Live</button>
                 <button type="button" class="btn btn-sm btn-danger-ghost" data-sp-reject>Reject</button>`
              : s.status === "active"
                ? `<button type="button" class="btn btn-sm btn-ghost" data-sp-pause>Pause</button>`
                : s.status === "paused"
                  ? `<button type="button" class="btn btn-sm btn-primary" data-sp-resume>Resume</button>`
                  : ""
          }
          <button type="button" class="btn btn-sm btn-ghost" data-sp-save>Save Edits</button>
          <button type="button" class="btn btn-sm btn-danger-ghost" data-sp-del>Delete</button>
        </div>
      </td>
    `;

    const readEdits = () => ({
      brand_name: tr.querySelector("[data-sp-brand]").value.trim(),
      tagline: tr.querySelector("[data-sp-tagline]").value.trim(),
      url: tr.querySelector("[data-sp-url]").value.trim(),
    });

    const callSponsorApi = async (payload, okMsg, btn) => {
      if (btn) btn.disabled = true;
      try {
        await api("/api/sponsors", { method: "POST", body: JSON.stringify({ id: s.id, ...payload }) });
        showToast(okMsg);
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
        if (btn) btn.disabled = false;
      }
    };

    tr.querySelector("[data-sp-approve]")?.addEventListener("click", (e) =>
      callSponsorApi({ action: "review", decision: "active", days: s.days || 7, ...readEdits() }, `Approved ${s.brand_name} — now live in CLI!`, e.currentTarget),
    );
    tr.querySelector("[data-sp-reject]")?.addEventListener("click", (e) =>
      callSponsorApi({ action: "review", decision: "rejected" }, `Rejected sponsor ${s.brand_name}`, e.currentTarget),
    );
    tr.querySelector("[data-sp-pause]")?.addEventListener("click", (e) =>
      callSponsorApi({ action: "toggle", status: "paused" }, `Paused ${s.brand_name}`, e.currentTarget),
    );
    tr.querySelector("[data-sp-resume]")?.addEventListener("click", (e) =>
      callSponsorApi({ action: "toggle", status: "active" }, `Resumed ${s.brand_name}`, e.currentTarget),
    );
    tr.querySelector("[data-sp-save]")?.addEventListener("click", (e) =>
      callSponsorApi({ action: "update", ...readEdits() }, `Saved edits for ${s.brand_name}`, e.currentTarget),
    );
    tr.querySelector("[data-sp-del]")?.addEventListener("click", (e) =>
      callSponsorApi({ action: "delete" }, `Deleted sponsor ${s.brand_name}`, e.currentTarget),
    );

    tbody.appendChild(tr);
  }
}

$("house-sponsor-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/sponsors", {
      method: "POST",
      body: JSON.stringify({
        action: "create_house",
        brand_name: $("house-brand").value.trim(),
        tagline: $("house-tagline").value.trim(),
        url: $("house-url").value.trim(),
        days: Number($("house-days").value) || 30,
      }),
    });
    $("house-brand").value = "";
    $("house-tagline").value = "";
    $("house-url").value = "";
    showToast("House ad is now live in the CLI!");
    await loadAll();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("refresh-sponsors-btn")?.addEventListener("click", () => loadAll());
