// Live read-only GitHub repository analyzer widget for the Openmi landing page.
// Plants a 48-hour (2-day) quota tracker in localStorage + cookie and enforces
// IP + browser limits server-side via `/functions/v1/repo-analyze` (3 prompts, 1M total tokens).

import {
  mountTurnstile,
  getTurnstileToken,
  resetTurnstile,
  isTurnstileEnabled,
  fetchCaptchaEnabled,
} from "/turnstile.js?v=20261205";

const ENDPOINT =
  window.OPENMI_ANALYZE_ENDPOINT ||
  "https://umjlmqeghfrfpduhkits.supabase.co/functions/v1/repo-analyze";

const STORAGE_KEY = "openmi_repo_analyzer_v1";
const COOKIE_CID_NAME = "openmi_demo_cid";
const COOKIE_USED_NAME = "openmi_demo_used";
const TWO_DAYS_SEC = 48 * 60 * 60;
const TWO_DAYS_MS = TWO_DAYS_SEC * 1000;
const MAX_PROMPTS = 3;
const MAX_TOKENS = 1_000_000;
const TURNSTILE_CONTAINER_ID = "analyzer-turnstile";

// ── Cookie & Storage Helpers (48-hour browser plant) ──

function readCookie(name) {
  const prefix = `${name}=`;
  const parts = document.cookie ? document.cookie.split(";") : [];
  for (const raw of parts) {
    const item = raw.trim();
    if (item.startsWith(prefix)) {
      return decodeURIComponent(item.slice(prefix.length));
    }
  }
  return "";
}

function writeCookie(name, value, maxAgeSec = TWO_DAYS_SEC) {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${name}=${encodeURIComponent(value)}; max-age=${Math.max(60, Math.floor(maxAgeSec))}; path=/; SameSite=Lax${secure}`;
}

function generateClientId() {
  const bytes = new Uint8Array(18);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function loadLocalState() {
  const now = Date.now();
  let parsed = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) parsed = JSON.parse(raw);
  } catch (_) {}

  const cookieCid = readCookie(COOKIE_CID_NAME);
  const cookieUsedRaw = readCookie(COOKIE_USED_NAME);
  let cookiePrompts = 0;
  let cookieTokens = 0;
  let cookieResetAt = null;
  if (cookieUsedRaw) {
    const [p, t, r] = cookieUsedRaw.split(":");
    const rNum = Number(r) || 0;
    if (rNum > now) {
      cookiePrompts = Number(p) || 0;
      cookieTokens = Number(t) || 0;
      cookieResetAt = rNum;
    }
  }

  let cid = (parsed && typeof parsed.client_id === "string" && parsed.client_id) || cookieCid || generateClientId();
  let promptsUsed = 0;
  let tokensUsed = 0;
  let resetAt = null;
  let lastRepo = (parsed && typeof parsed.last_repo === "string" && parsed.last_repo) || "";

  if (parsed && typeof parsed.reset_at === "number" && parsed.reset_at > now) {
    promptsUsed = Number(parsed.prompts_used) || 0;
    tokensUsed = Number(parsed.tokens_used) || 0;
    resetAt = parsed.reset_at;
  }

  // Merge cookie & localStorage so clearing one doesn't reset the 48h plant
  promptsUsed = Math.max(promptsUsed, cookiePrompts);
  tokensUsed = Math.max(tokensUsed, cookieTokens);
  if (cookieResetAt && (!resetAt || cookieResetAt > resetAt)) {
    resetAt = cookieResetAt;
  }

  const state = {
    client_id: cid,
    prompts_used: Math.min(MAX_PROMPTS, promptsUsed),
    tokens_used: Math.min(MAX_TOKENS, tokensUsed),
    reset_at: resetAt,
    last_repo: lastRepo,
  };
  saveLocalState(state);
  return state;
}

function saveLocalState(state) {
  const ttlSec =
    state.reset_at && state.reset_at > Date.now()
      ? Math.ceil((state.reset_at - Date.now()) / 1000)
      : TWO_DAYS_SEC;
  writeCookie(COOKIE_CID_NAME, state.client_id, TWO_DAYS_SEC);
  if (state.prompts_used > 0 || state.tokens_used > 0) {
    const effectiveReset = state.reset_at || Date.now() + TWO_DAYS_MS;
    state.reset_at = effectiveReset;
    writeCookie(
      COOKIE_USED_NAME,
      `${state.prompts_used}:${state.tokens_used}:${effectiveReset}`,
      ttlSec
    );
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (_) {}
}

// ── Formatting & Safe Markdown Renderer ──

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 1 : 2)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function formatResetCountdown(resetAt) {
  if (!resetAt || resetAt <= Date.now()) return "48h";
  const mins = Math.ceil((resetAt - Date.now()) / 60000);
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs >= 1) return `${hrs}h ${remMins}m`;
  return `${remMins}m`;
}

function renderInlineMarkdown(escapedLine) {
  return escapedLine
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
}

function renderAnalysisMarkdown(rawText) {
  // Strip any accidental fenced code blocks just in case
  const safeText = String(rawText || "").replace(/```[\s\S]*?```/g, (block) => {
    const inner = block.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "").trim();
    return inner ? `[Code omitted in read-only web mode]` : "";
  });

  const lines = safeText.split(/\r?\n/);
  const out = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }
    const escaped = escapeHtml(line);
    const headingMatch = escaped.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      closeList();
      out.push(`<div class="analyzer-heading">${renderInlineMarkdown(headingMatch[2])}</div>`);
      continue;
    }
    const listMatch = escaped.match(/^[-*•]\s+(.+)$/) || escaped.match(/^\d+\.\s+(.+)$/);
    if (listMatch) {
      if (!inList) {
        out.push('<ul class="analyzer-list">');
        inList = true;
      }
      out.push(`<li>${renderInlineMarkdown(listMatch[1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p class="chat-p">${renderInlineMarkdown(escaped)}</p>`);
  }
  closeList();
  return out.join("");
}

// ── Main Widget Controller ──

function initRepoAnalyzer() {
  const root = document.getElementById("repo-analyzer");
  if (!root) return;

  const repoInput = document.getElementById("analyzer-repo-input");
  const promptInput = document.getElementById("analyzer-prompt-input");
  const sendBtn = document.getElementById("analyzer-send-btn");
  const transcriptEl = document.getElementById("analyzer-transcript");
  const quotaBadge = document.getElementById("analyzer-quota-badge");
  const repoLabel = document.getElementById("analyzer-repo-label");
  const turnstileWrap = document.getElementById("analyzer-turnstile-wrap");
  const chips = root.querySelectorAll("[data-analyzer-prompt]");
  const repoPresets = root.querySelectorAll("[data-analyzer-repo]");

  const state = loadLocalState();
  const history = [];
  let activeRepoKey = "";
  let isRunning = false;

  if (state.last_repo && repoInput && !repoInput.value) {
    repoInput.value = state.last_repo;
  }

  function isExhausted() {
    return state.prompts_used >= MAX_PROMPTS || state.tokens_used >= MAX_TOKENS;
  }

  function updateQuotaUI() {
    const promptsLeft = Math.max(0, MAX_PROMPTS - state.prompts_used);
    const tokensLeft = Math.max(0, MAX_TOKENS - state.tokens_used);
    if (quotaBadge) {
      quotaBadge.textContent = isExhausted()
        ? `Limit reached`
        : `${promptsLeft} free chat${promptsLeft === 1 ? "" : "s"}`;
      quotaBadge.classList.toggle("is-exhausted", isExhausted());
    }

    const locked = isRunning || isExhausted();
    if (sendBtn) sendBtn.disabled = locked;
    if (promptInput) {
      promptInput.disabled = isExhausted();
      promptInput.placeholder = isExhausted()
        ? `Resets in ${formatResetCountdown(state.reset_at)} · Get CLI`
        : "Ask about this repo";
    }
    chips.forEach((btn) => {
      btn.disabled = locked;
    });
  }

  function scrollTranscript() {
    if (transcriptEl) {
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }
  }

  function appendConvertBanner(reason) {
    if (!transcriptEl || transcriptEl.querySelector(".analyzer-convert-card")) return;
    const card = document.createElement("div");
    card.className = "analyzer-convert-card";
    const headline =
      reason === "token_limit_reached"
        ? "1M free web analysis tokens used."
        : "3/3 free web chats complete.";
    card.innerHTML = `
      <div class="analyzer-convert-head">
        <span class="chat-convert-title">&#10022; ${escapeHtml(headline)}</span>
        <span class="chat-convert-reset">Resets in ${escapeHtml(formatResetCountdown(state.reset_at))}</span>
      </div>
      <p class="chat-convert-text">
        Want Openmi to edit files, run tests, and roll back with exact-byte <code>/diff</code> &amp; <code>/undo</code> on your local repo?
        Includes <strong>1M free starter tokens</strong> or bring your own API key (BYOK).
      </p>
      <div class="analyzer-convert-actions">
        <a href="/download" class="btn btn-primary btn-sm">Install Openmi CLI</a>
        <a href="/dashboard" class="btn btn-secondary btn-sm">Claim 1M Free Tokens</a>
      </div>
    `;
    transcriptEl.appendChild(card);
    scrollTranscript();
  }

  // Sync with server-side 48h IP+browser quota on load
  async function syncServerQuota() {
    try {
      const resp = await fetch(ENDPOINT, {
        method: "GET",
        headers: { "x-openmi-client-id": state.client_id },
        cache: "no-store",
      });
      if (!resp.ok) return;
      const data = await resp.json();
      if (typeof data.prompts_used === "number") {
        state.prompts_used = Math.max(state.prompts_used, data.prompts_used);
      }
      if (typeof data.tokens_used === "number") {
        state.tokens_used = Math.max(state.tokens_used, data.tokens_used);
      }
      if (typeof data.reset_at === "number" && data.reset_at > Date.now()) {
        state.reset_at = data.reset_at;
      }
      saveLocalState(state);
      updateQuotaUI();
      if (isExhausted()) {
        appendConvertBanner(
          state.tokens_used >= MAX_TOKENS ? "token_limit_reached" : "prompt_limit_reached"
        );
      }
    } catch (_) {
      // Offline or unreachable; local state still guards UI
    }
  }

  // Mount Cloudflare Turnstile if admin has captcha enabled
  fetchCaptchaEnabled().then((enabled) => {
    if (enabled && turnstileWrap) {
      turnstileWrap.style.display = "";
      mountTurnstile(TURNSTILE_CONTAINER_ID, { theme: "light" });
    }
  });

  async function runAnalysis(customPrompt) {
    if (isRunning) return;
    if (isExhausted()) {
      appendConvertBanner(
        state.tokens_used >= MAX_TOKENS ? "token_limit_reached" : "prompt_limit_reached"
      );
      return;
    }

    const repoVal = (repoInput?.value || "").trim();
    const promptVal = (typeof customPrompt === "string" ? customPrompt : promptInput?.value || "").trim();

    if (!repoVal) {
      repoInput?.focus();
      appendSystemError("Paste your public GitHub repository URL first (e.g. https://github.com/owner/repo).");
      return;
    }
    if (!promptVal) {
      promptInput?.focus();
      return;
    }

    let tsToken = "";
    if (isTurnstileEnabled()) {
      tsToken = getTurnstileToken(TURNSTILE_CONTAINER_ID);
      if (!tsToken) {
        if (turnstileWrap) turnstileWrap.style.display = "";
        mountTurnstile(TURNSTILE_CONTAINER_ID, { theme: "light" });
        appendSystemError("Please complete the quick Cloudflare check below, then press Send again.");
        return;
      }
    }

    // Reset conversation history if user switched repositories
    const normalizedRepoKey = repoVal.toLowerCase().replace(/\/+$/, "");
    if (activeRepoKey && activeRepoKey !== normalizedRepoKey) {
      history.length = 0;
    }
    activeRepoKey = normalizedRepoKey;
    state.last_repo = repoVal;
    saveLocalState(state);

    // Clear welcome state & inline error notice on first run
    const emptyState = transcriptEl?.querySelector(".analyzer-empty");
    if (emptyState) emptyState.remove();
    const prevNotice = transcriptEl?.querySelector(".analyzer-inline-notice");
    if (prevNotice) prevNotice.remove();

    isRunning = true;
    if (promptInput) {
      promptInput.value = "";
      promptInput.style.height = "auto";
    }
    updateQuotaUI();

    // User bubble (right-aligned)
    const userRow = document.createElement("div");
    userRow.className = "chat-msg chat-msg-user";
    const userBubble = document.createElement("div");
    userBubble.className = "chat-bubble chat-bubble-user";
    userBubble.textContent = promptVal;
    userRow.appendChild(userBubble);
    transcriptEl?.appendChild(userRow);

    // Assistant bubble (left-aligned)
    const botRow = document.createElement("div");
    botRow.className = "chat-msg chat-msg-bot";

    const avatar = document.createElement("div");
    avatar.className = "chat-msg-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.innerHTML = "&#10022;";
    botRow.appendChild(avatar);

    const botBubble = document.createElement("div");
    botBubble.className = "chat-bubble chat-bubble-bot";

    const statusEl = document.createElement("div");
    statusEl.className = "chat-status";
    statusEl.innerHTML = `<span class="analyzer-spinner"></span> Connecting to GitHub...`;
    botBubble.appendChild(statusEl);

    const toolsEl = document.createElement("div");
    toolsEl.className = "chat-tools";
    botBubble.appendChild(toolsEl);

    const answerEl = document.createElement("div");
    answerEl.className = "chat-answer";
    botBubble.appendChild(answerEl);

    botRow.appendChild(botBubble);
    transcriptEl?.appendChild(botRow);
    scrollTranscript();

    let answerRaw = "";

    try {
      const resp = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-openmi-client-id": state.client_id,
        },
        body: JSON.stringify({
          repo: repoVal,
          prompt: promptVal,
          history: history.slice(-4),
          client_id: state.client_id,
          turnstile_token: tsToken || undefined,
        }),
      });

      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        if (typeof errData.prompts_used === "number") {
          state.prompts_used = Math.max(state.prompts_used, errData.prompts_used);
        }
        if (typeof errData.tokens_used === "number") {
          state.tokens_used = Math.max(state.tokens_used, errData.tokens_used);
        }
        if (typeof errData.reset_at === "number") {
          state.reset_at = errData.reset_at;
        }
        saveLocalState(state);
        statusEl.remove();
        const errBox = document.createElement("div");
        errBox.className = "chat-error";
        errBox.textContent = errData.error || `Request failed (HTTP ${resp.status}).`;
        botBubble.appendChild(errBox);
        if (errData.code === "prompt_limit_reached" || errData.code === "token_limit_reached") {
          appendConvertBanner(errData.code);
        }
        return;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);

          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr) continue;

            let evt;
            try {
              evt = JSON.parse(jsonStr);
            } catch {
              continue;
            }

            if (evt.type === "status") {
              statusEl.innerHTML = `<span class="analyzer-spinner"></span> ${escapeHtml(evt.text || "Analyzing...")}`;
            } else if (evt.type === "repo_meta") {
              if (repoLabel) {
                repoLabel.textContent = `${evt.owner}/${evt.repo} (${evt.branch} · ${evt.file_count} files)`;
              }
              statusEl.innerHTML = `<span class="analyzer-spinner"></span> Browsing ${escapeHtml(evt.owner)}/${escapeHtml(evt.repo)}...`;
            } else if (evt.type === "tool_call") {
              const target =
                evt.args?.path || evt.args?.pattern || evt.args?.query || ".";
              statusEl.innerHTML = `<span class="analyzer-spinner"></span> Checking <code>${escapeHtml(String(target))}</code>...`;
            } else if (evt.type === "tool_result") {
              const pill = document.createElement("span");
              pill.className = evt.ok ? "chat-tool-pill" : "chat-tool-pill is-err";
              const icon = evt.ok ? "&#10003;" : "&#10007;";
              pill.innerHTML = `<span class="chat-tool-icon">${icon}</span> ${escapeHtml(evt.tool)}: ${escapeHtml(evt.summary || "")}`;
              toolsEl.appendChild(pill);
              scrollTranscript();
            } else if (evt.type === "text_delta") {
              statusEl.style.display = "none";
              answerRaw += evt.text || "";
              answerEl.innerHTML = renderAnalysisMarkdown(answerRaw);
              scrollTranscript();
            } else if (evt.type === "error") {
              statusEl.style.display = "none";
              const errBox = document.createElement("div");
              errBox.className = "chat-error";
              errBox.textContent = evt.message || "Analysis failed.";
              botBubble.appendChild(errBox);
            } else if (evt.type === "done") {
              statusEl.remove();
              if (typeof evt.prompts_used === "number") {
                state.prompts_used = Math.max(state.prompts_used, evt.prompts_used);
              }
              if (typeof evt.tokens_used === "number") {
                state.tokens_used = Math.max(state.tokens_used, evt.tokens_used);
              }
              if (typeof evt.reset_at === "number" && evt.reset_at > Date.now()) {
                state.reset_at = evt.reset_at;
              }
              saveLocalState(state);

              if (answerRaw.trim()) {
                history.push({ role: "user", content: promptVal });
                history.push({ role: "assistant", content: answerRaw.trim() });

                const foot = document.createElement("div");
                foot.className = "chat-turn-meta";
                const turnTok = Number(evt.turn_tokens) || 0;
                const remP = Math.max(0, MAX_PROMPTS - state.prompts_used);
                foot.innerHTML = `<span>${formatTokens(turnTok)} tokens · ${remP} free chat${remP === 1 ? "" : "s"} left</span><span>Read-only · <a href="/download">Install CLI for full access</a></span>`;
                botBubble.appendChild(foot);
              }

              if (isExhausted()) {
                appendConvertBanner(
                  state.tokens_used >= MAX_TOKENS ? "token_limit_reached" : "prompt_limit_reached"
                );
              }
            }
          }
        }
      }
    } catch (err) {
      statusEl.remove();
      const errBox = document.createElement("div");
      errBox.className = "chat-error";
      errBox.textContent =
        err instanceof Error ? err.message : "Network error while contacting Openmi.";
      botBubble.appendChild(errBox);
    } finally {
      isRunning = false;
      if (isTurnstileEnabled()) {
        resetTurnstile(TURNSTILE_CONTAINER_ID);
      }
      updateQuotaUI();
      scrollTranscript();
    }
  }

  function appendSystemError(msg) {
    if (!transcriptEl) return;
    const prev = transcriptEl.querySelector(".analyzer-inline-notice");
    if (prev) prev.remove();
    const el = document.createElement("div");
    el.className = "chat-error analyzer-inline-notice";
    el.textContent = msg;
    transcriptEl.appendChild(el);
    scrollTranscript();
  }

  // Auto-resize textarea
  promptInput?.addEventListener("input", () => {
    promptInput.style.height = "auto";
    promptInput.style.height = `${Math.min(promptInput.scrollHeight, 140)}px`;
  });

  // Event listeners
  sendBtn?.addEventListener("click", () => runAnalysis());

  promptInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      runAnalysis();
    }
  });

  chips.forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = btn.getAttribute("data-analyzer-prompt") || "";
      if (p) runAnalysis(p);
    });
  });

  repoPresets.forEach((btn) => {
    btn.addEventListener("click", () => {
      const r = btn.getAttribute("data-analyzer-repo") || "";
      if (repoInput && r) {
        repoInput.value = r;
        repoInput.focus();
      }
    });
  });

  updateQuotaUI();
  syncServerQuota();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initRepoAnalyzer);
} else {
  initRepoAnalyzer();
}
