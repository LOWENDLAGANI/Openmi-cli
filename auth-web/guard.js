// Openmi Site Access Guard
// Two-pass, multi-signal adblock verification with control checks so normal users
// never experience a false positive or a split-second blocker flash.

(function () {
  if (window.__omGuardInit) return;
  window.__omGuardInit = true;

  const CONTROL_URL = "/favicon.svg";
  const BAIT_SCRIPT_URL = "/ads.js";
  const BAIT_SCRIPT_MARKER = "OpenmiAds";
  const ADSTERRA_URL = "https://bauval.org/22/8fb24c62ba068f85c4fc3ad80acd1f06";
  const GOOGLE_ADS_URL = "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js";

  const SCORE_THRESHOLD = 2;
  const INITIAL_DELAY_MS = 300;
  const REVERIFY_DELAY_MS = 550;
  const FETCH_TIMEOUT_MS = 4000;
  const COSMETIC_SETTLE_MS = 250;

  let isLocked = false;
  let hostEl = null;
  let lockStyleEl = null;
  let observer = null;
  let integrityTimer = null;
  let checkInFlight = false;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function nextFrames(count) {
    return new Promise((resolve) => {
      let remaining = count;
      function step() {
        remaining -= 1;
        if (remaining <= 0) resolve();
        else requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    });
  }

  function waitForVisible() {
    if (document.visibilityState === "visible") return Promise.resolve();
    return new Promise((resolve) => {
      function onChange() {
        if (document.visibilityState === "visible") {
          document.removeEventListener("visibilitychange", onChange);
          resolve();
        }
      }
      document.addEventListener("visibilitychange", onChange);
    });
  }

  async function fetchWithTimeout(url, options) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      : null;
    try {
      const res = await fetch(url, {
        ...options,
        signal: controller ? controller.signal : undefined,
      });
      return { ok: true, res };
    } catch (err) {
      const isAbort = err && (err.name === "AbortError" || err.code === 20);
      return { ok: false, aborted: isAbort, err };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Control check: verify same-origin connectivity so offline/flaky networks never trigger a block.
  async function checkSameOriginControl() {
    if (navigator.onLine === false) return false;
    const sep = CONTROL_URL.includes("?") ? "&" : "?";
    const result = await fetchWithTimeout(`${CONTROL_URL}${sep}_c=${Date.now()}`, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
    });
    return Boolean(result.ok && result.res && result.res.ok);
  }

  // Probe 1 (weight 2): same-origin /ads.js blocked or redirected to an empty/noop surrogate.
  async function probeSameOriginAdScript() {
    const sep = BAIT_SCRIPT_URL.includes("?") ? "&" : "?";
    const result = await fetchWithTimeout(`${BAIT_SCRIPT_URL}${sep}_v=${Date.now()}`, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
    });
    if (!result.ok) {
      // Only count genuine block errors, not timeouts.
      return !result.aborted;
    }
    if (!result.res.ok) return true;
    try {
      const text = await result.res.text();
      if (!text || !text.includes(BAIT_SCRIPT_MARKER)) {
        return true;
      }
    } catch (_) {
      return false;
    }
    return false;
  }

  // Probe 2 (weight 2): cosmetic filter hides/collapses/removes an ad-bait element
  // while an identically styled neutral control element remains rendered.
  async function probeCosmeticDom() {
    if (document.visibilityState !== "visible" || !document.body) return false;

    const baseStyle =
      "position:fixed!important;left:-9999px!important;top:-9999px!important;" +
      "width:300px!important;height:250px!important;pointer-events:none!important;" +
      "overflow:hidden!important;margin:0!important;padding:0!important;border:0!important;";

    const ctrl = document.createElement("div");
    ctrl.className = "om-layout-probe";
    ctrl.setAttribute("data-om-probe", "1");
    ctrl.setAttribute("aria-hidden", "true");
    ctrl.style.cssText = baseStyle;
    const ctrlInner = document.createElement("div");
    ctrlInner.style.cssText = "width:100px;height:100px;display:block;";
    ctrlInner.textContent = "\u00a0";
    ctrl.appendChild(ctrlInner);

    const bait = document.createElement("div");
    bait.className = "adsbox ad-banner ad-unit pub_300x250 pub_300x250m text-ad textAd ad-placement";
    bait.setAttribute("data-ad-slot", "openmi-banner");
    bait.setAttribute("data-om-probe", "1");
    bait.setAttribute("aria-hidden", "true");
    bait.style.cssText = baseStyle;
    const baitInner = document.createElement("div");
    baitInner.className = "ad-content";
    baitInner.style.cssText = "width:100px;height:100px;display:block;";
    baitInner.textContent = "\u00a0";
    bait.appendChild(baitInner);

    document.body.appendChild(ctrl);
    document.body.appendChild(bait);

    try {
      await nextFrames(2);
      await sleep(COSMETIC_SETTLE_MS);

      // Do not trust geometry if the tab went to the background mid-check.
      if (document.visibilityState !== "visible") return false;

      // Control element MUST be healthy and rendered; otherwise abort cosmetic probe.
      if (!document.body.contains(ctrl)) return false;
      const ctrlStyle = window.getComputedStyle(ctrl);
      if (
        !ctrlStyle ||
        ctrlStyle.display === "none" ||
        ctrlStyle.visibility === "hidden" ||
        ctrl.offsetHeight < 200 ||
        ctrl.offsetWidth < 200
      ) {
        return false;
      }

      // Now inspect the ad-bait element.
      if (!document.body.contains(bait)) return true;
      const baitStyle = window.getComputedStyle(bait);
      const baitRect = bait.getBoundingClientRect();
      const innerRect = baitInner.getBoundingClientRect();

      if (
        !baitStyle ||
        baitStyle.display === "none" ||
        baitStyle.visibility === "hidden" ||
        baitStyle.opacity === "0" ||
        bait.offsetHeight < 50 ||
        bait.offsetWidth < 50 ||
        baitRect.height < 50 ||
        innerRect.height < 50
      ) {
        return true;
      }

      return false;
    } finally {
      if (ctrl.parentNode) ctrl.parentNode.removeChild(ctrl);
      if (bait.parentNode) bait.parentNode.removeChild(bait);
    }
  }

  // Probe 3a/3b (weight 1 each): external ad network endpoints in no-cors mode.
  // Timeouts are ignored; only hard client/DNS blocks (TypeError) count.
  async function probeExternalAdUrl(url) {
    const result = await fetchWithTimeout(url, {
      method: "GET",
      mode: "no-cors",
      cache: "no-store",
    });
    if (!result.ok) {
      return !result.aborted;
    }
    return false;
  }

  async function runSinglePass() {
    if (navigator.onLine === false) return { aborted: true, score: 0 };
    if (document.visibilityState !== "visible") return { aborted: true, score: 0 };

    const controlOk = await checkSameOriginControl();
    if (!controlOk) return { aborted: true, score: 0 };

    const [scriptBlocked, cosmeticBlocked, adsterraBlocked, googleAdsBlocked] = await Promise.all([
      probeSameOriginAdScript(),
      probeCosmeticDom(),
      probeExternalAdUrl(ADSTERRA_URL),
      probeExternalAdUrl(GOOGLE_ADS_URL),
    ]);

    // Re-check connectivity after probes in case the user dropped offline mid-pass.
    if (navigator.onLine === false) return { aborted: true, score: 0 };

    let score = 0;
    if (scriptBlocked) score += 2;
    if (cosmeticBlocked) score += 2;
    if (adsterraBlocked) score += 1;
    if (googleAdsBlocked) score += 1;

    // If any network-based probe fired, double-check that the same-origin control is still healthy.
    if (score >= SCORE_THRESHOLD && (scriptBlocked || adsterraBlocked || googleAdsBlocked)) {
      const controlStillOk = await checkSameOriginControl();
      if (!controlStillOk) return { aborted: true, score: 0 };
    }

    return {
      aborted: false,
      score,
    };
  }

  // Two-pass confirmation: both passes must independently confirm adblock is active.
  async function detectConfirmedAdblock() {
    const pass1 = await runSinglePass();
    if (pass1.aborted || pass1.score < SCORE_THRESHOLD) {
      return false;
    }

    await sleep(REVERIFY_DELAY_MS);
    await waitForVisible();

    const pass2 = await runSinglePass();
    if (pass2.aborted || pass2.score < SCORE_THRESHOLD) {
      return false;
    }

    return true;
  }

  function applyPageInertState() {
    if (!document.body) return;
    for (const child of Array.from(document.body.children)) {
      if (child === hostEl || child.getAttribute("data-om-probe") === "1") continue;
      if (!child.hasAttribute("inert")) {
        child.setAttribute("inert", "");
      }
      if (child.getAttribute("aria-hidden") !== "true") {
        child.setAttribute("aria-hidden", "true");
      }
    }
  }

  function ensureLockStyle() {
    if (lockStyleEl && document.head && document.head.contains(lockStyleEl)) return;
    lockStyleEl = document.createElement("style");
    lockStyleEl.textContent =
      "html, body { overflow: hidden !important; height: 100% !important; overscroll-behavior: none !important; }" +
      "body > *:not([data-om-gate='1']):not([data-om-probe='1']) { filter: blur(10px) !important; pointer-events: none !important; user-select: none !important; }";
    (document.head || document.documentElement).appendChild(lockStyleEl);
  }

  function buildGateElement() {
    const host = document.createElement("div");
    host.setAttribute("data-om-gate", "1");
    host.style.cssText =
      "position:fixed!important;inset:0!important;z-index:2147483647!important;" +
      "display:block!important;visibility:visible!important;opacity:1!important;" +
      "width:100vw!important;height:100dvh!important;pointer-events:auto!important;";

    const shadow = host.attachShadow({ mode: "closed" });
    const hostname = window.location.hostname || "this website";

    shadow.innerHTML = `
      <style>
        *, *::before, *::after { box-sizing: border-box; }
        .backdrop {
          position: fixed;
          inset: 0;
          display: grid;
          place-items: center;
          padding: 20px;
          background:
            radial-gradient(60% 55% at 15% 20%, rgba(255, 181, 216, 0.35) 0%, rgba(255, 181, 216, 0) 70%),
            radial-gradient(55% 55% at 85% 22%, rgba(198, 255, 77, 0.22) 0%, rgba(198, 255, 77, 0) 70%),
            rgba(20, 20, 23, 0.86);
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          color: #141417;
          -webkit-font-smoothing: antialiased;
        }
        .card {
          width: 100%;
          max-width: 460px;
          background: #ffffff;
          border: 1px solid #e5e5e7;
          border-radius: 20px;
          padding: 32px 28px 28px;
          box-shadow: 0 24px 64px rgba(0, 0, 0, 0.32);
          text-align: center;
        }
        .icon-wrap {
          width: 56px;
          height: 56px;
          margin: 0 auto 18px;
          border-radius: 16px;
          background: #141417;
          color: #FFB5D8;
          display: grid;
          place-items: center;
          box-shadow: inset 0 0 0 1px rgba(255, 181, 216, 0.28);
        }
        .icon-wrap svg {
          width: 28px;
          height: 28px;
          display: block;
        }
        h1 {
          margin: 0 0 10px;
          font-size: 22px;
          font-weight: 700;
          letter-spacing: -0.025em;
          color: #141417;
          line-height: 1.25;
        }
        .lead {
          margin: 0 0 18px;
          font-size: 14.5px;
          line-height: 1.6;
          color: #4a4a52;
        }
        .steps {
          text-align: left;
          background: #f6f6f7;
          border: 1px solid #e5e5e7;
          border-radius: 12px;
          padding: 14px 16px;
          margin: 0 0 20px;
          font-size: 13.5px;
          line-height: 1.55;
          color: #3f3f46;
        }
        .steps-title {
          font-weight: 600;
          color: #141417;
          margin: 0 0 8px;
          font-size: 13px;
        }
        .steps ol {
          margin: 0;
          padding-left: 18px;
        }
        .steps li + li {
          margin-top: 5px;
        }
        .host {
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: 12.5px;
          background: #ffffff;
          border: 1px solid #e5e5e7;
          border-radius: 6px;
          padding: 1px 6px;
          color: #141417;
        }
        .btn {
          width: 100%;
          appearance: none;
          border: 0;
          border-radius: 12px;
          padding: 13px 18px;
          background: #141417;
          color: #ffffff;
          font-family: inherit;
          font-size: 14.5px;
          font-weight: 600;
          cursor: pointer;
          transition: background 0.15s ease, transform 0.12s ease, opacity 0.15s ease;
        }
        .btn:hover:not(:disabled) {
          background: #27272c;
        }
        .btn:active:not(:disabled) {
          transform: translateY(1px);
        }
        .btn:disabled {
          opacity: 0.65;
          cursor: wait;
        }
        .status {
          margin: 12px 0 0;
          min-height: 20px;
          font-size: 13px;
          color: #9d174d;
          font-weight: 500;
        }
      </style>
      <div class="backdrop" role="alertdialog" aria-modal="true" aria-labelledby="om-gate-title">
        <div class="card">
          <div class="icon-wrap" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
              <line x1="9" y1="9" x2="15" y2="15"/>
              <line x1="15" y1="9" x2="9" y2="15"/>
            </svg>
          </div>
          <h1 id="om-gate-title">Ad Blocker Detected</h1>
          <p class="lead">
            Openmi relies on lightweight ads to keep the platform free and accessible. Please disable your ad blocker to continue using this website.
          </p>
          <div class="steps">
            <div class="steps-title">How to continue:</div>
            <ol>
              <li>Disable your ad blocker or browser shields for <span class="host"></span>.</li>
              <li>If you use a DNS blocker (Pi-hole, AdGuard DNS, NextDNS), allowlist this site.</li>
              <li>Click the button below to recheck and reload.</li>
            </ol>
          </div>
          <button type="button" class="btn" id="om-recheck-btn">I've disabled my ad blocker — Recheck</button>
          <p class="status" id="om-status" aria-live="polite"></p>
        </div>
      </div>
    `;

    const hostSpan = shadow.querySelector(".host");
    if (hostSpan) hostSpan.textContent = hostname;

    const btn = shadow.getElementById("om-recheck-btn");
    const statusEl = shadow.getElementById("om-status");
    if (btn) {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "Rechecking...";
        if (statusEl) statusEl.textContent = "";

        try {
          const pass = await runSinglePass();
          if (!pass.aborted && pass.score < SCORE_THRESHOLD) {
            window.location.reload();
            return;
          }
          if (statusEl) {
            statusEl.textContent =
              "Ad blocker is still active. Please disable it for this site and try again.";
          }
        } catch (_) {
          if (statusEl) {
            statusEl.textContent = "Could not verify yet. Please try refreshing the page.";
          }
        } finally {
          btn.disabled = false;
          btn.textContent = "I've disabled my ad blocker — Recheck";
        }
      });
    }

    return host;
  }

  let isMounting = false;

  function mountGate() {
    if (!document.body || isMounting) return;
    isMounting = true;
    try {
      ensureLockStyle();
      if (!hostEl || !document.body.contains(hostEl)) {
        hostEl = buildGateElement();
        document.body.appendChild(hostEl);
      } else {
        const style = window.getComputedStyle(hostEl);
        if (
          !style ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.opacity === "0" ||
          hostEl.offsetHeight === 0
        ) {
          hostEl.remove();
          hostEl = buildGateElement();
          document.body.appendChild(hostEl);
        }
      }
      applyPageInertState();
    } finally {
      isMounting = false;
    }
  }

  function lockSite() {
    if (isLocked) return;
    isLocked = true;
    mountGate();

    // Prevent escaping the lock via DevTools element deletion or style tampering.
    if (!observer && typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(() => {
        if (!isLocked) return;
        mountGate();
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "class", "hidden", "inert"],
      });
    }

    if (!integrityTimer) {
      integrityTimer = setInterval(() => {
        if (!isLocked) return;
        mountGate();
      }, 1500);
    }
  }

  async function runGuard() {
    if (isLocked || checkInFlight) return;
    checkInFlight = true;
    try {
      await waitForVisible();
      await sleep(INITIAL_DELAY_MS);
      await waitForVisible();

      const confirmed = await detectConfirmedAdblock();
      if (confirmed) {
        lockSite();
      }
    } finally {
      checkInFlight = false;
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", runGuard, { once: true });
  } else {
    runGuard();
  }

  window.addEventListener("pageshow", (event) => {
    if (event.persisted && !isLocked) {
      runGuard();
    }
  });
})();
