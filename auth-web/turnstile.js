// Shared Cloudflare Turnstile widget helper for Openmi web pages.
// Replace TURNSTILE_SITE_KEY below with your Cloudflare Turnstile Site Key
// from https://dash.cloudflare.com/?to=/:account/turnstile

export const TURNSTILE_SITE_KEY = window.OPENMI_TURNSTILE_SITE_KEY || "0x4AAAAAAGYHL3ohFluM7wM3";
const CAPTCHA_CONFIG_ENDPOINT = "https://umjlmqeghfrfpduhkits.supabase.co/functions/v1/cli-auth/config";

const widgetIds = new Map();
const tokens = new Map();
let scriptPromise = null;
let remoteCaptchaEnabled = true;
let configPromise = null;

export function fetchCaptchaEnabled() {
  if (!TURNSTILE_SITE_KEY) {
    remoteCaptchaEnabled = false;
    return Promise.resolve(false);
  }
  if (configPromise) return configPromise;
  configPromise = fetch(CAPTCHA_CONFIG_ENDPOINT, { cache: "no-store" })
    .then((resp) => (resp.ok ? resp.json() : null))
    .then((data) => {
      remoteCaptchaEnabled = data?.captcha_enabled !== false;
      return remoteCaptchaEnabled;
    })
    .catch(() => {
      remoteCaptchaEnabled = true;
      return true;
    });
  return configPromise;
}

// Prefetch immediately so the toggle state is ready before forms are submitted.
fetchCaptchaEnabled();

function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]');
    if (existing) {
      existing.addEventListener("load", () => resolve(window.turnstile));
      existing.addEventListener("error", () => reject(new Error("Turnstile script failed to load")));
      return;
    }
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.defer = true;
    s.onload = () => resolve(window.turnstile);
    s.onerror = () => reject(new Error("Turnstile script failed to load"));
    document.head.appendChild(s);
  });
  return scriptPromise;
}

export async function mountTurnstile(containerId, opts = {}) {
  const el = document.getElementById(containerId);
  if (!el) return;
  if (!TURNSTILE_SITE_KEY) {
    el.style.display = "none";
    return;
  }
  const enabled = await fetchCaptchaEnabled();
  if (!enabled) {
    el.style.display = "none";
    tokens.delete(containerId);
    return;
  }
  el.style.display = "";
  try {
    const ts = await loadTurnstileScript();
    if (!ts) return;
    if (widgetIds.has(containerId)) {
      ts.reset(widgetIds.get(containerId));
      return;
    }
    const id = ts.render(el, {
      sitekey: TURNSTILE_SITE_KEY,
      theme: opts.theme || "dark",
      callback: (token) => tokens.set(containerId, token),
      "expired-callback": () => tokens.delete(containerId),
      "error-callback": () => tokens.delete(containerId),
    });
    widgetIds.set(containerId, id);
  } catch (_) {
    // Non-fatal if script is blocked; server-side check will handle enforcement.
  }
}

export function getTurnstileToken(containerId) {
  if (!TURNSTILE_SITE_KEY || !remoteCaptchaEnabled) return "";
  const id = widgetIds.get(containerId);
  if (window.turnstile && id !== undefined) {
    const live = window.turnstile.getResponse(id);
    if (live) return live;
  }
  return tokens.get(containerId) || "";
}

export function resetTurnstile(containerId) {
  tokens.delete(containerId);
  const id = widgetIds.get(containerId);
  if (window.turnstile && id !== undefined) {
    try {
      window.turnstile.reset(id);
    } catch (_) {
      // ignore
    }
  }
}

export function isTurnstileEnabled() {
  return Boolean(TURNSTILE_SITE_KEY) && remoteCaptchaEnabled;
}
