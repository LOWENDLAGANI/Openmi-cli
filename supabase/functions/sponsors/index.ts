// Supabase Edge Function: sponsors
// Endpoints:
//   GET  /functions/v1/sponsors -> Returns active approved CLI sponsors + package prices + payment link.
//   POST /functions/v1/sponsors -> Multipart sponsor ad submission + receipt upload (Turnstile protected).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkSimpleRateLimit, getClientIp } from "../_shared/upstash.ts";
import { verifyTurnstileToken } from "../_shared/turnstile.ts";

const DEFAULT_PAYMENT_LINK = "https://sociabuzz.com/minetallestmc/tribe";
const MAX_RECEIPT_BYTES = 5 * 1024 * 1024; // 5 MB

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function safeHttpUrl(raw: unknown, fallback = ""): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (/^https?:\/\//i.test(s)) return s;
  return fallback;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return jsonResponse({ ok: true }, 200);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "unconfigured", message: "Server configuration missing." }, 503);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Load live package pricing & payment link
  let paymentLink = safeHttpUrl(Deno.env.get("PAYMENT_LINK"), DEFAULT_PAYMENT_LINK);
  let price7d = 25;
  let price14d = 45;
  let price30d = 80;

  try {
    const { data: cfg } = await admin
      .from("app_settings")
      .select("payment_link, sponsor_7d_price_myr, sponsor_14d_price_myr, sponsor_30d_price_myr")
      .eq("id", 1)
      .maybeSingle();
    if (cfg) {
      paymentLink = safeHttpUrl(cfg.payment_link, paymentLink);
      if (typeof cfg.sponsor_7d_price_myr === "number" && cfg.sponsor_7d_price_myr > 0) price7d = cfg.sponsor_7d_price_myr;
      if (typeof cfg.sponsor_14d_price_myr === "number" && cfg.sponsor_14d_price_myr > 0) price14d = cfg.sponsor_14d_price_myr;
      if (typeof cfg.sponsor_30d_price_myr === "number" && cfg.sponsor_30d_price_myr > 0) price30d = cfg.sponsor_30d_price_myr;
    }
  } catch (_) {
    // Use defaults if not migrated yet.
  }

  const packages = [
    { id: "7d", name: "7-Day CLI Sponsor", days: 7, price_myr: price7d },
    { id: "14d", name: "14-Day CLI Sponsor", days: 14, price_myr: price14d },
    { id: "30d", name: "30-Day CLI Sponsor", days: 30, price_myr: price30d },
  ];

  if (req.method === "GET") {
    const nowIso = new Date().toISOString();
    const { data: rows, error } = await admin
      .from("cli_sponsors")
      .select("id, brand_name, tagline, url")
      .eq("status", "active")
      .or(`ends_at.is.null,ends_at.gt.${nowIso}`)
      .order("created_at", { ascending: false })
      .limit(20);

    if (error) {
      return jsonResponse({ error: "db_error", message: error.message }, 500);
    }

    const sponsors = Array.isArray(rows) ? rows : [];
    // If ?track=1 is passed (e.g. from CLI startup), increment impression for one random active sponsor.
    const urlObj = new URL(req.url);
    if (urlObj.searchParams.get("track") === "1" && sponsors.length > 0) {
      const picked = sponsors[Math.floor(Math.random() * sponsors.length)];
      if (picked?.id) {
        admin.rpc("increment_sponsor_impression", { p_id: picked.id }).then(() => {}, () => {});
      }
    }

    return jsonResponse(
      {
        sponsors,
        packages,
        payment_link: paymentLink,
      },
      200,
      { "Cache-Control": "public, max-age=60" },
    );
  }

  if (req.method === "POST") {
    const clientIp = getClientIp(req);
    const rl = await checkSimpleRateLimit("sponsors_submit", clientIp, 5, 300);
    if (!rl.allowed) {
      return jsonResponse(
        { error: "rate_limited", message: "Too many submissions. Please wait a few minutes." },
        429,
      );
    }

    let form: FormData;
    try {
      form = await req.formData();
    } catch (_) {
      return jsonResponse({ error: "invalid_request", message: "Expected multipart/form-data body." }, 400);
    }

    const tsCheck = await verifyTurnstileToken(String(form.get("turnstile_token") ?? ""), req);
    if (!tsCheck.ok) {
      return jsonResponse({ error: "turnstile_failed", message: tsCheck.message }, 400);
    }

    const brandName = String(form.get("brand_name") ?? "").trim().slice(0, 40);
    const tagline = String(form.get("tagline") ?? "").trim().slice(0, 100);
    const targetUrl = safeHttpUrl(form.get("url"));
    const contactEmail = String(form.get("contact_email") ?? "").trim().slice(0, 160);
    const packageId = String(form.get("package_id") ?? "").trim();
    const reference = String(form.get("reference") ?? "").trim().slice(0, 120);
    const amountMyr = Math.round(Number(form.get("amount_myr") ?? 0) * 100) / 100;

    if (!brandName) {
      return jsonResponse({ error: "invalid_brand", message: "Brand name is required (max 40 chars)." }, 400);
    }
    if (!tagline) {
      return jsonResponse({ error: "invalid_tagline", message: "Tagline is required (max 100 chars)." }, 400);
    }
    if (!targetUrl) {
      return jsonResponse({ error: "invalid_url", message: "Target URL must start with https:// or http://." }, 400);
    }
    if (!contactEmail || !contactEmail.includes("@")) {
      return jsonResponse({ error: "invalid_email", message: "Valid contact email is required." }, 400);
    }

    const pkg = packages.find((p) => p.id === packageId);
    if (!pkg) {
      return jsonResponse({ error: "invalid_package", message: "Choose 7d, 14d, or 30d." }, 400);
    }
    if (!reference) {
      return jsonResponse({ error: "invalid_reference", message: "Payment reference is required." }, 400);
    }
    if (!Number.isFinite(amountMyr) || amountMyr <= 0 || amountMyr > 100000) {
      return jsonResponse({ error: "invalid_amount", message: "Please enter a valid payment amount." }, 400);
    }

    const file = form.get("receipt");
    if (!(file instanceof File) || file.size === 0) {
      return jsonResponse({ error: "missing_receipt", message: "Please attach your payment receipt." }, 400);
    }
    if (file.size > MAX_RECEIPT_BYTES) {
      return jsonResponse({ error: "file_too_large", message: "Receipt must be 5 MB or smaller." }, 400);
    }
    const mime = (file.type || "").toLowerCase();
    const ext = MIME_TO_EXT[mime];
    if (!ext) {
      return jsonResponse({ error: "invalid_file_type", message: "Receipt must be PNG, JPEG, WEBP, or PDF." }, 400);
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const validSig =
      bytes.length >= 12 &&
      ((mime === "image/png" &&
        bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
        bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) ||
        (mime === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
        (mime === "image/webp" &&
          bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
          bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) ||
        (mime === "application/pdf" &&
          bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d));
    if (!validSig) {
      return jsonResponse(
        { error: "invalid_file_signature", message: "File contents do not match the declared image/PDF format." },
        400,
      );
    }

    const receiptPath = `sponsors/${crypto.randomUUID()}.${ext}`;
    const { error: uploadErr } = await admin.storage
      .from("receipts")
      .upload(receiptPath, bytes, { contentType: mime, upsert: false });

    if (uploadErr) {
      return jsonResponse({ error: "upload_failed", message: uploadErr.message }, 500);
    }

    const { data: inserted, error: insertErr } = await admin
      .from("cli_sponsors")
      .insert({
        brand_name: brandName,
        tagline,
        url: targetUrl,
        contact_email: contactEmail,
        package_id: pkg.id,
        days: pkg.days,
        amount_myr: amountMyr,
        reference,
        receipt_path: receiptPath,
        status: "pending",
      })
      .select("id, brand_name, tagline, url, package_id, status, created_at")
      .single();

    if (insertErr) {
      await admin.storage.from("receipts").remove([receiptPath]).catch(() => {});
      return jsonResponse({ error: "db_error", message: insertErr.message }, 500);
    }

    return jsonResponse({ ok: true, sponsor: inserted }, 201);
  }

  return jsonResponse({ error: "method_not_allowed" }, 405);
});
