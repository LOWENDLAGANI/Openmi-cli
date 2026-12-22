// Openmi Edge Function: POST /functions/v1/search
// Authenticated web search proxy backed by Tavily.
// TAVILY_API_KEY is stored as a Supabase secret and never exposed to clients.
//
// Request:
//   POST /functions/v1/search
//   Headers: Authorization: Bearer <supabase_access_token>
//   Body:    { query: string, max_results?: number, domains?: string[], recency?: "day"|"week"|"month"|"year" }
//
// Response:
//   200 OK { query: string, results: Array<{ title: string, url: string, snippet: string, published?: string }> }

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { verifyAuthenticatedUser } from "../_shared/auth.ts";
import { checkSimpleRateLimit } from "../_shared/upstash.ts";

const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const TAVILY_TIMEOUT_MS = 15_000;
const MAX_QUERY_CHARS = 500;
const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS_CAP = 10;
const MAX_DOMAINS = 20;
const MAX_TITLE_CHARS = 240;
const MAX_SNIPPET_CHARS = 600;

// Per-user rate limits (Upstash sliding window).
const SEARCH_RPM_LIMIT = 20;
const SEARCH_HOURLY_LIMIT = 120;

const VALID_RECENCY: Record<string, "day" | "week" | "month" | "year"> = {
  day: "day",
  d: "day",
  week: "week",
  w: "week",
  month: "month",
  m: "month",
  year: "year",
  y: "year",
};

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function normalizeDomain(raw: string): string | null {
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^https?:\/\//, "");
  s = s.split("/")[0] ?? "";
  s = s.split(":")[0] ?? "";
  s = s.replace(/^\.+|\.+$/g, "");
  if (!s || s.length > 253 || !s.includes(".")) return null;
  if (!/^[a-z0-9.-]+$/.test(s)) return null;
  return s;
}

function truncateText(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars).trimEnd() + "...";
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  published?: string;
}

/**
 * Billing hook for future credit/unit metering on web search calls.
 * Currently free (0 units); plug in unit deduction or usage logging here when needed.
 */
async function maybeChargeSearchUnits(
  _admin: SupabaseClient,
  _userId: string,
  _resultCount: number,
): Promise<{ chargedUnits: number }> {
  return { chargedUnits: 0 };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return jsonResponse({ ok: true }, 200);
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed", message: "Use POST" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const auth = await verifyAuthenticatedUser(admin, req);
  if (!auth.ok) {
    return jsonResponse({ error: auth.error, message: auth.message }, auth.status);
  }

  const rpm = await checkSimpleRateLimit("web_search_rpm", auth.userId, SEARCH_RPM_LIMIT, 60);
  if (!rpm.allowed) {
    return jsonResponse(
      {
        error: "rate_limited",
        message: "Too many web searches. Please wait a moment and try again.",
      },
      429,
      { "Retry-After": String(rpm.resetSecs) },
    );
  }

  const hourly = await checkSimpleRateLimit("web_search_hr", auth.userId, SEARCH_HOURLY_LIMIT, 3600);
  if (!hourly.allowed) {
    return jsonResponse(
      {
        error: "rate_limited",
        message: "Hourly web search limit reached. Please try again later.",
      },
      429,
      { "Retry-After": String(hourly.resetSecs) },
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: "invalid_request", message: "Expected JSON object body" }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "invalid_request", message: "Expected valid JSON body" }, 400);
  }

  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) {
    return jsonResponse({ error: "invalid_query", message: "`query` is required" }, 400);
  }
  if (query.length > MAX_QUERY_CHARS) {
    return jsonResponse(
      { error: "invalid_query", message: `\`query\` must be at most ${MAX_QUERY_CHARS} characters` },
      400,
    );
  }

  let maxResults = DEFAULT_MAX_RESULTS;
  if (body.max_results !== undefined && body.max_results !== null) {
    const n = Number(body.max_results);
    if (!Number.isFinite(n) || n < 1) {
      return jsonResponse({ error: "invalid_max_results", message: "`max_results` must be a positive integer" }, 400);
    }
    maxResults = Math.min(MAX_RESULTS_CAP, Math.max(1, Math.floor(n)));
  }

  let domains: string[] = [];
  if (body.domains !== undefined && body.domains !== null) {
    if (!Array.isArray(body.domains)) {
      return jsonResponse({ error: "invalid_domains", message: "`domains` must be an array of hostnames" }, 400);
    }
    const seen = new Set<string>();
    for (const entry of body.domains.slice(0, MAX_DOMAINS)) {
      if (typeof entry !== "string") continue;
      const cleaned = normalizeDomain(entry);
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        domains.push(cleaned);
      }
    }
  }

  let recency: "day" | "week" | "month" | "year" | undefined;
  if (body.recency !== undefined && body.recency !== null && body.recency !== "") {
    if (typeof body.recency !== "string") {
      return jsonResponse(
        { error: "invalid_recency", message: "`recency` must be one of: day, week, month, year" },
        400,
      );
    }
    const normalized = VALID_RECENCY[body.recency.trim().toLowerCase()];
    if (!normalized) {
      return jsonResponse(
        { error: "invalid_recency", message: "`recency` must be one of: day, week, month, year" },
        400,
      );
    }
    recency = normalized;
  }

  const tavilyApiKey = (Deno.env.get("TAVILY_API_KEY") ?? "").trim();
  if (!tavilyApiKey) {
    return jsonResponse(
      { error: "search_unconfigured", message: "Web search is not configured on this server." },
      503,
    );
  }

  const tavilyPayload: Record<string, unknown> = {
    query,
    max_results: maxResults,
    search_depth: "basic",
    include_answer: false,
    include_raw_content: false,
  };
  if (domains.length > 0) {
    tavilyPayload.include_domains = domains;
  }
  if (recency) {
    tavilyPayload.time_range = recency;
  }

  let upstreamResp: Response;
  try {
    upstreamResp = await fetch(TAVILY_SEARCH_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tavilyApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(tavilyPayload),
      signal: AbortSignal.timeout(TAVILY_TIMEOUT_MS),
    });
  } catch (err) {
    const isTimeout = err instanceof DOMException && err.name === "TimeoutError";
    return jsonResponse(
      {
        error: isTimeout ? "search_timeout" : "search_upstream_error",
        message: isTimeout ? "Web search timed out. Please try again." : "Web search provider request failed.",
      },
      504,
    );
  }

  if (!upstreamResp.ok) {
    const status = upstreamResp.status === 429 ? 429 : 502;
    return jsonResponse(
      {
        error: status === 429 ? "upstream_rate_limited" : "search_upstream_error",
        message:
          status === 429
            ? "Web search provider is temporarily busy. Please try again shortly."
            : `Web search provider returned HTTP ${upstreamResp.status}.`,
      },
      status,
    );
  }

  let upstreamJson: { results?: Array<Record<string, unknown>> };
  try {
    upstreamJson = (await upstreamResp.json()) as { results?: Array<Record<string, unknown>> };
  } catch {
    return jsonResponse(
      { error: "search_upstream_error", message: "Invalid JSON returned by web search provider." },
      502,
    );
  }

  const rawResults = Array.isArray(upstreamJson.results) ? upstreamJson.results : [];
  const results: SearchResultItem[] = [];
  for (const item of rawResults.slice(0, maxResults)) {
    if (!item || typeof item !== "object") continue;
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (!url || !isHttpUrl(url)) continue;
    const title = truncateText(typeof item.title === "string" ? item.title : url, MAX_TITLE_CHARS);
    const snippet = truncateText(
      typeof item.content === "string"
        ? item.content
        : typeof item.snippet === "string"
        ? item.snippet
        : "",
      MAX_SNIPPET_CHARS,
    );
    const publishedRaw =
      typeof item.published_date === "string"
        ? item.published_date.trim()
        : typeof item.published === "string"
        ? item.published.trim()
        : "";
    const normalizedItem: SearchResultItem = { title, url, snippet };
    if (publishedRaw) {
      normalizedItem.published = publishedRaw;
    }
    results.push(normalizedItem);
  }

  await maybeChargeSearchUnits(admin, auth.userId, results.length);

  return jsonResponse({ query, results }, 200);
});
