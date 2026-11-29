import { getSupabaseConfig, readBody, requireAdminAuth, sendJson, supabaseFetch } from "./_supabase.js";

async function signReceiptUrl(supabaseUrl, receiptPath, expiresIn = 600) {
  if (!receiptPath) return null;
  try {
    const encodedPath = receiptPath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const res = await supabaseFetch(`/storage/v1/object/sign/receipts/${encodedPath}`, {
      method: "POST",
      body: JSON.stringify({ expiresIn }),
    });
    const signed = res?.signedURL || res?.signedUrl;
    if (!signed) return null;
    if (/^https?:\/\//i.test(signed)) return signed;
    return `${supabaseUrl}/storage/v1${signed.startsWith("/") ? "" : "/"}${signed}`;
  } catch (_) {
    return null;
  }
}

export default async function handler(req, res) {
  try {
    if (!requireAdminAuth(req, res)) return;
    const { url: supabaseUrl } = getSupabaseConfig();

    if (req.method === "GET") {
      const rows = await supabaseFetch(
        "/rest/v1/cli_sponsors?select=*&order=created_at.desc&limit=60",
      ).catch(() => []);
      const list = Array.isArray(rows) ? rows : [];
      const pending = list.filter((r) => r.status === "pending").reverse();
      const rest = list.filter((r) => r.status !== "pending");
      const ordered = [...pending, ...rest];

      const enriched = await Promise.all(
        ordered.map(async (r, idx) => ({
          ...r,
          receipt_url:
            r.receipt_path && (r.status === "pending" || idx < 20)
              ? await signReceiptUrl(supabaseUrl, r.receipt_path, 600)
              : null,
        })),
      );

      return sendJson(res, 200, {
        pending_count: pending.length,
        sponsors: enriched,
      });
    }

    if (req.method === "POST") {
      const body = await readBody(req);
      const action = String(body.action || "").trim();

      if (action === "create_house") {
        const brandName = String(body.brand_name || "").trim().slice(0, 40);
        const tagline = String(body.tagline || "").trim().slice(0, 100);
        const url = String(body.url || "").trim();
        const days = Math.max(1, Math.min(3650, Math.floor(Number(body.days) || 30)));
        if (!brandName || !tagline || !/^https?:\/\//i.test(url)) {
          return sendJson(res, 400, { error: "brand_name, tagline, and https:// url are required." });
        }
        const now = new Date();
        const endsAt = new Date(now.getTime() + days * 86400_000).toISOString();
        const created = await supabaseFetch("/rest/v1/cli_sponsors", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({
            brand_name: brandName,
            tagline,
            url,
            contact_email: "house@openmi.space",
            package_id: "house",
            days,
            amount_myr: 0,
            reference: "HOUSE-PROMO",
            receipt_path: "",
            status: "active",
            starts_at: now.toISOString(),
            ends_at: endsAt,
            decided_at: now.toISOString(),
            decision_note: "House promo created by admin",
          }),
        });
        return sendJson(res, 201, { ok: true, sponsor: Array.isArray(created) ? created[0] : created });
      }

      const id = String(body.id || "").trim();
      if (!id) return sendJson(res, 400, { error: "id is required" });

      if (action === "delete") {
        await supabaseFetch(`/rest/v1/cli_sponsors?id=eq.${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        return sendJson(res, 200, { ok: true });
      }

      if (action === "update" || action === "review") {
        const patch = {};
        if (typeof body.brand_name === "string" && body.brand_name.trim()) {
          patch.brand_name = body.brand_name.trim().slice(0, 40);
        }
        if (typeof body.tagline === "string" && body.tagline.trim()) {
          patch.tagline = body.tagline.trim().slice(0, 100);
        }
        if (typeof body.url === "string" && /^https?:\/\//i.test(body.url.trim())) {
          patch.url = body.url.trim();
        }
        if (body.days !== undefined) {
          const d = Math.max(1, Math.min(3650, Math.floor(Number(body.days) || 7)));
          patch.days = d;
        }
        if (typeof body.decision_note === "string") {
          patch.decision_note = body.decision_note.trim().slice(0, 500);
        }

        if (action === "review") {
          const decision = String(body.decision || "").trim();
          if (!["active", "rejected"].includes(decision)) {
            return sendJson(res, 400, { error: "decision must be active or rejected" });
          }
          const now = new Date();
          patch.status = decision;
          patch.decided_at = now.toISOString();
          if (decision === "active") {
            const days = patch.days || Math.max(1, Math.floor(Number(body.days) || 7));
            patch.starts_at = now.toISOString();
            patch.ends_at = new Date(now.getTime() + days * 86400_000).toISOString();
          }
        }

        const updated = await supabaseFetch(`/rest/v1/cli_sponsors?id=eq.${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify(patch),
        });
        return sendJson(res, 200, { ok: true, sponsor: Array.isArray(updated) ? updated[0] : updated });
      }

      if (action === "toggle") {
        const nextStatus = String(body.status || "").trim();
        if (!["active", "paused"].includes(nextStatus)) {
          return sendJson(res, 400, { error: "status must be active or paused" });
        }
        const updated = await supabaseFetch(`/rest/v1/cli_sponsors?id=eq.${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ status: nextStatus }),
        });
        return sendJson(res, 200, { ok: true, sponsor: Array.isArray(updated) ? updated[0] : updated });
      }

      return sendJson(res, 400, { error: "Unknown action" });
    }

    return sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    return sendJson(res, err.status || 500, { error: err.message || "Internal server error" });
  }
}
