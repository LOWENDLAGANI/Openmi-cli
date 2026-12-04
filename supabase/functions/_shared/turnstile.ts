// Shared Cloudflare Turnstile server-side token verifier for Supabase Edge Functions.
//
// Set the `TURNSTILE_SECRET_KEY` secret in Supabase Edge Function secrets to enforce verification.
// If `TURNSTILE_SECRET_KEY` is unset, verification is skipped so deployments do not break before
// keys are configured.

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export interface TurnstileResult {
  ok: boolean;
  message?: string;
}

// Reads the global `captcha_enabled` flag from `public.app_settings` (controlled by the Admin Panel).
// Fails closed (returns `true`) if the database cannot be reached or the column is absent.
export async function isCaptchaEnabled(): Promise<boolean> {
  const supabaseUrl = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
  const serviceRoleKey = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
  if (!supabaseUrl || !serviceRoleKey) return true;
  try {
    const resp = await fetch(`${supabaseUrl}/rest/v1/app_settings?id=eq.1&select=captcha_enabled`, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
    });
    if (!resp.ok) return true;
    const rows = (await resp.json().catch(() => null)) as Array<{ captcha_enabled?: unknown }> | null;
    if (Array.isArray(rows) && rows.length > 0 && rows[0]?.captcha_enabled === false) {
      return false;
    }
    return true;
  } catch (_) {
    return true;
  }
}

export async function verifyTurnstileToken(
  token: string | null | undefined,
  req: Request,
): Promise<TurnstileResult> {
  if (!(await isCaptchaEnabled())) {
    return { ok: true };
  }

  const secret = (Deno.env.get("TURNSTILE_SECRET_KEY") ?? "").trim();
  if (!secret) {
    if ((Deno.env.get("TURNSTILE_BYPASS_DEV") ?? "").trim().toLowerCase() === "true") {
      return { ok: true };
    }
    console.error("TURNSTILE_SECRET_KEY is not configured");
    return {
      ok: false,
      message: "Verification service is temporarily unavailable. Please try again later.",
    };
  }

  const cleanToken = typeof token === "string" ? token.trim() : "";
  if (!cleanToken) {
    return { ok: false, message: "Please complete the Cloudflare verification check." };
  }

  const remoteIp =
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "";

  const body = new URLSearchParams({
    secret,
    response: cleanToken,
  });
  if (remoteIp) {
    body.set("remoteip", remoteIp);
  }

  try {
    const resp = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      success?: boolean;
      "error-codes"?: string[];
    };
    if (data.success) {
      return { ok: true };
    }
    return {
      ok: false,
      message: "Cloudflare verification failed. Please refresh and try again.",
    };
  } catch (_) {
    return {
      ok: false,
      message: "Could not verify Cloudflare challenge. Please try again.",
    };
  }
}
