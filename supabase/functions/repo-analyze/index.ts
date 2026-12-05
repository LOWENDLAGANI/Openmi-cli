// Supabase Edge Function: repo-analyze
// Public, zero-signup live GitHub repository analyzer powered by Gemini API.
//
// Routes:
//   GET  /functions/v1/repo-analyze  -> Returns remaining 48h quota for caller's IP + browser client_id.
//   POST /functions/v1/repo-analyze  -> Streams SSE events while browsing a real public GitHub repo
//                                       in strict read-only / analyze-only mode.
//
// Required Supabase Secrets:
//   GEMINI_API_KEY             (Google AI Studio / Gemini API key)
// Optional Supabase Secrets:
//   GEMINI_DEMO_MODEL          (default: "gemini-2.5-flash")
//   GITHUB_DEMO_TOKEN          (read-only GitHub PAT to raise GitHub API limit from 60/hr to 5,000/hr)
//   UPSTASH_REDIS_REST_URL     (for 48h IP + browser quota & repo tree caching)
//   UPSTASH_REDIS_REST_TOKEN
//   TURNSTILE_SECRET_KEY       (enforced when app_settings.captcha_enabled is true)

import { getClientIp } from "../_shared/upstash.ts";
import { verifyTurnstileToken } from "../_shared/turnstile.ts";

const MAX_PROMPTS = 3;
const MAX_TOTAL_TOKENS = 1_000_000;
const QUOTA_WINDOW_SEC = 48 * 60 * 60; // 2 days (48 hours)
const CONCURRENCY_LEASE_SEC = 90;
const TREE_CACHE_TTL_SEC = 15 * 60; // 15 minutes
const MAX_AGENT_ROUNDS = 8;
const MAX_FILE_READ_BYTES = 32_000;
const MAX_FILE_READ_LINES = 250;
const MAX_BODY_BYTES = 64 * 1024;
const REDIS_TIMEOUT_MS = 2500;
const GEMINI_TIMEOUT_MS = 45_000;
const GITHUB_TIMEOUT_MS = 12_000;

const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-openmi-client-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const SYSTEM_PROMPT = `You are Openmi CLI running in strict READ-ONLY web analysis mode (--permission read-only) on a real public GitHub repository.

HARD RULES (NEVER VIOLATE):
1. ANALYZE ONLY — DO NOT WRITE CODE.
   - Never output code blocks (\`\`\`...\`\`\`), code snippets, diffs, patches, or rewritten implementations.
   - You may reference symbol names, file paths, and line numbers inline (e.g., \`src/main.rs:42\`), and explain what should change in plain English, but never write replacement code.
   - If the user asks you to write, generate, refactor, or fix code, politely note that the web sandbox is read-only analysis only, give them the exact diagnosis and plain-English fix strategy, and mention they can run \`openmi\` locally to apply edits with exact-byte \`/diff\` and \`/undo\`.
2. GROUND EVERY CLAIM IN REAL FILES.
   - Always inspect the repository with your read-only tools (\`list_dir\`, \`glob\`, \`read_file\`, \`grep\`) before answering.
   - Never guess file contents or invent paths. Cite exact file paths and line numbers you actually read.
3. BE CONCISE, TECHNICAL, AND HIGH-SIGNAL.
   - Structure findings cleanly with short headings and bullet points.
   - Prioritize real architectural insights, concrete bugs, edge cases, and security/performance findings over generic praise.`;

const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "list_dir",
        description:
          "List files and subdirectories at a relative directory path in the GitHub repository (use '' or '.' for the repo root).",
        parameters: {
          type: "OBJECT",
          properties: {
            path: {
              type: "STRING",
              description: "Relative directory path, e.g. '' or 'src/routes'.",
            },
          },
        },
      },
      {
        name: "glob",
        description:
          "Find file paths in the repository matching a glob pattern (e.g. '**/*.rs', 'src/**/*.ts', '*config*').",
        parameters: {
          type: "OBJECT",
          properties: {
            pattern: {
              type: "STRING",
              description: "Glob pattern to match against repository file paths.",
            },
          },
          required: ["pattern"],
        },
      },
      {
        name: "read_file",
        description:
          "Read a text file from the GitHub repository with 1-indexed line numbers. Use offset and limit for large files.",
        parameters: {
          type: "OBJECT",
          properties: {
            path: {
              type: "STRING",
              description: "Exact relative file path from list_dir or glob.",
            },
            offset: {
              type: "INTEGER",
              description: "1-indexed starting line number (default 1).",
            },
            limit: {
              type: "INTEGER",
              description: "Maximum number of lines to return (default 160, max 250).",
            },
          },
          required: ["path"],
        },
      },
      {
        name: "grep",
        description:
          "Search for a keyword or identifier across the repository's source files.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Text or identifier to search for.",
            },
            path_prefix: {
              type: "STRING",
              description: "Optional directory prefix to narrow the search, e.g. 'src/'.",
            },
          },
          required: ["query"],
        },
      },
    ],
  },
];

// ── Helpers ──

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
}

function sanitizeClientId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9_-]{12,80}$/.test(trimmed)) return "";
  return trimmed;
}

interface ParsedRepo {
  owner: string;
  repo: string;
  branch?: string;
}

function parseGitHubRepo(raw: string): ParsedRepo | null {
  const input = raw.trim();
  if (!input || input.length > 300) return null;

  let pathPart = input;
  if (/^https?:\/\//i.test(input)) {
    try {
      const url = new URL(input);
      if (url.hostname.toLowerCase() !== "github.com" && url.hostname.toLowerCase() !== "www.github.com") {
        return null;
      }
      pathPart = url.pathname;
    } catch {
      return null;
    }
  } else if (/^(www\.)?github\.com\//i.test(input)) {
    pathPart = input.replace(/^(www\.)?github\.com\//i, "");
  }

  const segments = pathPart.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (segments.length < 2) return null;

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
    return null;
  }
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    return null;
  }

  let branch: string | undefined;
  if (segments.length >= 4 && (segments[2] === "tree" || segments[2] === "blob")) {
    const candidate = segments[3];
    if (/^[A-Za-z0-9_./-]{1,120}$/.test(candidate) && !candidate.includes("..")) {
      branch = candidate;
    }
  }

  return { owner, repo, branch };
}

// ── Upstash Redis (48h IP + Browser Quota & Tree Cache) ──

function getUpstashConfig(): { url: string; token: string } | null {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") ?? "").trim().replace(/\/+$/, "");
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") ?? "").trim();
  if (!url || !token) return null;
  return { url, token };
}

async function redisCmd<T = unknown>(command: (string | number)[]): Promise<T | null> {
  const cfg = getUpstashConfig();
  if (!cfg) return null;
  try {
    const resp = await fetch(cfg.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const json = (await resp.json()) as { result?: T; error?: string };
    if (json.error) {
      console.warn(`[repo-analyze] Redis error: ${json.error}`);
      return null;
    }
    return (json.result ?? null) as T | null;
  } catch {
    return null;
  }
}

interface QuotaState {
  prompts_used: number;
  prompts_limit: number;
  tokens_used: number;
  tokens_limit: number;
  reset_at: number | null;
}

const READ_QUOTA_LUA = `
local ipPrompts = tonumber(redis.call("GET", KEYS[1]) or "0")
local ipTokens  = tonumber(redis.call("GET", KEYS[2]) or "0")
local ipTtl     = redis.call("TTL", KEYS[1])
local cidPrompts = 0
local cidTokens  = 0
local cidTtl     = -1
if tonumber(ARGV[1]) == 1 then
  cidPrompts = tonumber(redis.call("GET", KEYS[3]) or "0")
  cidTokens  = tonumber(redis.call("GET", KEYS[4]) or "0")
  cidTtl     = redis.call("TTL", KEYS[3])
end
local maxPrompts = math.max(ipPrompts, cidPrompts)
local maxTokens  = math.max(ipTokens, cidTokens)
local maxTtl     = math.max(ipTtl, cidTtl)
return { maxPrompts, maxTokens, maxTtl }
`;

const RESERVE_TURN_LUA = `
local ipPKey   = KEYS[1]
local ipTKey   = KEYS[2]
local cidPKey  = KEYS[3]
local cidTKey  = KEYS[4]
local lockKey  = KEYS[5]

local hasCid      = tonumber(ARGV[1])
local maxPrompts  = tonumber(ARGV[2])
local maxTokens   = tonumber(ARGV[3])
local windowSec   = tonumber(ARGV[4])
local lockSec     = tonumber(ARGV[5])

if redis.call("EXISTS", lockKey) == 1 then
  return { -2, 0, 0, redis.call("TTL", lockKey) }
end

local ipP  = tonumber(redis.call("GET", ipPKey) or "0")
local ipT  = tonumber(redis.call("GET", ipTKey) or "0")
local cidP = 0
local cidT = 0
if hasCid == 1 then
  cidP = tonumber(redis.call("GET", cidPKey) or "0")
  cidT = tonumber(redis.call("GET", cidTKey) or "0")
end

local curP = math.max(ipP, cidP)
local curT = math.max(ipT, cidT)
local ttl  = math.max(redis.call("TTL", ipPKey), hasCid == 1 and redis.call("TTL", cidPKey) or -1)

if curP >= maxPrompts then
  return { -1, curP, curT, ttl }
end
if curT >= maxTokens then
  return { -3, curP, curT, ttl }
end

local nextP = curP + 1
local ipTtl = redis.call("TTL", ipPKey)
if ipTtl <= 0 then ipTtl = windowSec end
redis.call("SET", ipPKey, nextP, "EX", ipTtl)
if redis.call("EXISTS", ipTKey) == 0 then
  redis.call("SET", ipTKey, curT, "EX", ipTtl)
end

if hasCid == 1 then
  local cidTtl = redis.call("TTL", cidPKey)
  if cidTtl <= 0 then cidTtl = windowSec end
  redis.call("SET", cidPKey, nextP, "EX", cidTtl)
  if redis.call("EXISTS", cidTKey) == 0 then
    redis.call("SET", cidTKey, curT, "EX", cidTtl)
  end
end

redis.call("SET", lockKey, "1", "EX", lockSec)
return { 1, nextP, curT, ipTtl }
`;

const RECORD_TOKENS_LUA = `
local ipPKey   = KEYS[1]
local ipTKey   = KEYS[2]
local cidPKey  = KEYS[3]
local cidTKey  = KEYS[4]
local lockKey  = KEYS[5]

local hasCid    = tonumber(ARGV[1])
local deltaTok  = tonumber(ARGV[2])
local windowSec = tonumber(ARGV[3])
local refundPrompt = tonumber(ARGV[4])

redis.call("DEL", lockKey)

if refundPrompt == 1 then
  local ipP = tonumber(redis.call("GET", ipPKey) or "0")
  if ipP > 0 then
    local ipTtl = redis.call("TTL", ipPKey)
    if ipTtl <= 0 then ipTtl = windowSec end
    redis.call("SET", ipPKey, ipP - 1, "EX", ipTtl)
  end
  if hasCid == 1 then
    local cidP = tonumber(redis.call("GET", cidPKey) or "0")
    if cidP > 0 then
      local cidTtl = redis.call("TTL", cidPKey)
      if cidTtl <= 0 then cidTtl = windowSec end
      redis.call("SET", cidPKey, cidP - 1, "EX", cidTtl)
    end
  end
end

local ipT = tonumber(redis.call("GET", ipTKey) or "0")
local cidT = hasCid == 1 and tonumber(redis.call("GET", cidTKey) or "0") or 0
local nextT = math.max(ipT, cidT) + deltaTok

if deltaTok > 0 then
  local ipTtl = redis.call("TTL", ipPKey)
  if ipTtl <= 0 then ipTtl = windowSec end
  redis.call("SET", ipTKey, nextT, "EX", ipTtl)
  if hasCid == 1 then
    local cidTtl = redis.call("TTL", cidPKey)
    if cidTtl <= 0 then cidTtl = windowSec end
    redis.call("SET", cidTKey, nextT, "EX", cidTtl)
  end
end

local curP = math.max(
  tonumber(redis.call("GET", ipPKey) or "0"),
  hasCid == 1 and tonumber(redis.call("GET", cidPKey) or "0") or 0
)
local ttl = math.max(redis.call("TTL", ipPKey), hasCid == 1 and redis.call("TTL", cidPKey) or -1)
return { curP, nextT, ttl }
`;

async function getQuotaKeys(ip: string, clientId: string) {
  const ipHash = await sha256Hex(`ip:${ip}`);
  const cidHash = clientId ? await sha256Hex(`cid:${clientId}`) : "none";
  return {
    ipPKey: `openmi:demo:ip:${ipHash}:p`,
    ipTKey: `openmi:demo:ip:${ipHash}:t`,
    cidPKey: `openmi:demo:cid:${cidHash}:p`,
    cidTKey: `openmi:demo:cid:${cidHash}:t`,
    lockKey: `openmi:demo:lock:${ipHash}`,
    hasCid: clientId ? 1 : 0,
  };
}

async function readQuota(ip: string, clientId: string): Promise<QuotaState> {
  const keys = await getQuotaKeys(ip, clientId);
  const res = await redisCmd<number[]>([
    "EVAL",
    READ_QUOTA_LUA,
    4,
    keys.ipPKey,
    keys.ipTKey,
    keys.cidPKey,
    keys.cidTKey,
    keys.hasCid,
  ]);
  if (!Array.isArray(res) || res.length < 3) {
    return {
      prompts_used: 0,
      prompts_limit: MAX_PROMPTS,
      tokens_used: 0,
      tokens_limit: MAX_TOTAL_TOKENS,
      reset_at: null,
    };
  }
  const ttl = Number(res[2]) || 0;
  return {
    prompts_used: Number(res[0]) || 0,
    prompts_limit: MAX_PROMPTS,
    tokens_used: Number(res[1]) || 0,
    tokens_limit: MAX_TOTAL_TOKENS,
    reset_at: ttl > 0 ? Date.now() + ttl * 1000 : null,
  };
}

// ── GitHub Real Repository Client ──

interface RepoMeta {
  owner: string;
  repo: string;
  branch: string;
  description: string;
  stars: number;
  language: string;
  tree: Array<{ path: string; type: "blob" | "tree"; size?: number }>;
  truncated: boolean;
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Openmi-CLI-Web-Analyzer",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = (Deno.env.get("GITHUB_DEMO_TOKEN") ?? "").trim();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

async function fetchRepoMetaAndTree(parsed: ParsedRepo): Promise<RepoMeta> {
  const cacheKey = `openmi:demo:repo:${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}:${parsed.branch ?? "default"}`;
  const cached = await redisCmd<string>(["GET", cacheKey]);
  if (typeof cached === "string" && cached.length > 0) {
    try {
      return JSON.parse(cached) as RepoMeta;
    } catch {
      // ignore corrupted cache
    }
  }

  const repoResp = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
    { headers: githubHeaders(), signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) },
  );

  if (repoResp.status === 404) {
    throw new Error("Repository not found or is private. Only public GitHub repositories can be analyzed.");
  }
  if (repoResp.status === 403 || repoResp.status === 429) {
    throw new Error("GitHub API rate limit reached. Please try again in a few minutes.");
  }
  if (!repoResp.ok) {
    throw new Error(`Could not load GitHub repository (HTTP ${repoResp.status}).`);
  }

  const repoJson = (await repoResp.json()) as {
    default_branch?: string;
    description?: string | null;
    stargazers_count?: number;
    language?: string | null;
    private?: boolean;
  };
  if (repoJson.private) {
    throw new Error("Only public GitHub repositories can be analyzed.");
  }

  const branch = parsed.branch || repoJson.default_branch || "main";

  const treeResp = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers: githubHeaders(), signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) },
  );
  if (!treeResp.ok) {
    throw new Error(`Could not read repository tree for branch "${branch}" (HTTP ${treeResp.status}).`);
  }

  const treeJson = (await treeResp.json()) as {
    tree?: Array<{ path?: string; type?: string; size?: number }>;
    truncated?: boolean;
  };

  const tree = (treeJson.tree ?? [])
    .filter((item) => item.path && (item.type === "blob" || item.type === "tree"))
    .slice(0, 6000)
    .map((item) => ({
      path: item.path!,
      type: item.type as "blob" | "tree",
      size: item.size,
    }));

  const meta: RepoMeta = {
    owner: parsed.owner,
    repo: parsed.repo,
    branch,
    description: repoJson.description || "",
    stars: repoJson.stargazers_count || 0,
    language: repoJson.language || "",
    tree,
    truncated: Boolean(treeJson.truncated),
  };

  // Cache lightweight tree metadata for 15 minutes
  try {
    const serialized = JSON.stringify(meta);
    if (serialized.length < 400_000) {
      await redisCmd(["SET", cacheKey, serialized, "EX", TREE_CACHE_TTL_SEC]);
    }
  } catch {
    // ignore cache write failure
  }

  return meta;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(.+/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, "i");
}

function isLikelyTextPath(path: string): boolean {
  const lower = path.toLowerCase();
  const binaryExts = [
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svgz",
    ".pdf", ".zip", ".tar", ".gz", ".7z", ".rar", ".wasm", ".exe", ".dll",
    ".so", ".dylib", ".class", ".jar", ".pyc", ".o", ".a", ".mp3", ".mp4",
    ".mov", ".avi", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".db", ".sqlite",
  ];
  return !binaryExts.some((ext) => lower.endsWith(ext));
}

async function executeReadOnlyTool(
  toolName: string,
  args: Record<string, unknown>,
  meta: RepoMeta,
  fileCache: Map<string, string>,
): Promise<{ output: string; summary: string; ok: boolean }> {
  if (toolName === "list_dir") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const norm = rawPath.replace(/^\/+|\/+$/g, "").replace(/^\.$/, "");
    const prefix = norm ? `${norm}/` : "";

    const entries = new Map<string, "dir" | "file">();
    for (const item of meta.tree) {
      if (prefix && !item.path.startsWith(prefix)) continue;
      const rest = prefix ? item.path.slice(prefix.length) : item.path;
      if (!rest) continue;
      const slash = rest.indexOf("/");
      if (slash === -1) {
        entries.set(rest, item.type === "tree" ? "dir" : "file");
      } else {
        entries.set(rest.slice(0, slash), "dir");
      }
    }

    const sorted = Array.from(entries.entries())
      .sort((a, b) => (a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1] === "dir" ? -1 : 1))
      .slice(0, 120)
      .map(([name, kind]) => (kind === "dir" ? `${name}/` : name));

    if (sorted.length === 0) {
      return {
        output: `Directory "${norm || "."}" is empty or does not exist.`,
        summary: `${norm || "."} (0 entries)`,
        ok: false,
      };
    }
    return {
      output: sorted.join("\n"),
      summary: `${norm || "."} (${sorted.length} entries)`,
      ok: true,
    };
  }

  if (toolName === "glob") {
    const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
    if (!pattern) {
      return { output: "Missing required parameter: pattern", summary: "invalid pattern", ok: false };
    }
    const re = globToRegex(pattern);
    const matches = meta.tree
      .filter((item) => item.type === "blob" && re.test(item.path))
      .map((item) => item.path)
      .slice(0, 120);

    return {
      output: matches.length > 0 ? matches.join("\n") : `No files matched "${pattern}".`,
      summary: `${pattern} (${matches.length} matches)`,
      ok: true,
    };
  }

  if (toolName === "read_file") {
    const rawPath = typeof args.path === "string" ? args.path.trim().replace(/^\/+/, "") : "";
    if (!rawPath || rawPath.includes("..")) {
      return { output: "Invalid file path.", summary: "blocked path", ok: false };
    }
    const entry = meta.tree.find((item) => item.type === "blob" && item.path === rawPath);
    if (!entry) {
      return {
        output: `File "${rawPath}" does not exist in ${meta.owner}/${meta.repo}@${meta.branch}.`,
        summary: `${rawPath} (not found)`,
        ok: false,
      };
    }
    if (!isLikelyTextPath(rawPath)) {
      return {
        output: `Skipped binary file "${rawPath}".`,
        summary: `${rawPath} (binary skipped)`,
        ok: false,
      };
    }

    let text = fileCache.get(rawPath);
    if (text === undefined) {
      const encodedPath = rawPath.split("/").map(encodeURIComponent).join("/");
      const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(meta.owner)}/${encodeURIComponent(meta.repo)}/${encodeURIComponent(meta.branch)}/${encodedPath}`;
      const resp = await fetch(rawUrl, { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
      if (!resp.ok) {
        return {
          output: `Failed to fetch "${rawPath}" (HTTP ${resp.status}).`,
          summary: `${rawPath} (HTTP ${resp.status})`,
          ok: false,
        };
      }
      const buf = new Uint8Array(await resp.arrayBuffer());
      // Reject NUL-byte binaries
      const sampleLen = Math.min(buf.length, 4096);
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          return { output: `Skipped binary file "${rawPath}".`, summary: `${rawPath} (binary)`, ok: false };
        }
      }
      text = new TextDecoder("utf-8", { fatal: false }).decode(buf.slice(0, 256_000));
      fileCache.set(rawPath, text);
    }

    const lines = text.split(/\r?\n/);
    const offset = Math.max(1, Number.isFinite(Number(args.offset)) ? Math.floor(Number(args.offset)) : 1);
    const limit = Math.min(
      MAX_FILE_READ_LINES,
      Math.max(1, Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : 160),
    );
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    let rendered = slice.map((line, i) => `${offset + i}: ${line}`).join("\n");
    if (rendered.length > MAX_FILE_READ_BYTES) {
      rendered = rendered.slice(0, MAX_FILE_READ_BYTES) + "\n... [truncated]";
    }
    const endLine = offset + slice.length - 1;
    const footer =
      endLine < lines.length
        ? `\n[Showing lines ${offset}-${endLine} of ${lines.length}. Pass offset=${endLine + 1} to read more.]`
        : `\n[End of file (${lines.length} lines total).]`;

    return {
      output: rendered + footer,
      summary: `${rawPath} (lines ${offset}-${endLine}/${lines.length})`,
      ok: true,
    };
  }

  if (toolName === "grep") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const pathPrefix = typeof args.path_prefix === "string"
      ? args.path_prefix.trim().replace(/^\/+/, "")
      : "";
    if (!query || query.length < 2) {
      return { output: "Query must be at least 2 characters.", summary: "invalid query", ok: false };
    }

    // Prefer GitHub Code Search if GITHUB_DEMO_TOKEN is configured
    const token = (Deno.env.get("GITHUB_DEMO_TOKEN") ?? "").trim();
    if (token) {
      const q = `${query} repo:${meta.owner}/${meta.repo}${pathPrefix ? ` path:${pathPrefix}` : ""}`;
      const resp = await fetch(
        `https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=15`,
        {
          headers: {
            ...githubHeaders(),
            Accept: "application/vnd.github.text-match+json",
          },
          signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
        },
      );
      if (resp.ok) {
        const data = (await resp.json()) as {
          items?: Array<{
            path: string;
            text_matches?: Array<{ fragment?: string }>;
          }>;
        };
        const items = data.items ?? [];
        if (items.length === 0) {
          return { output: `No matches found for "${query}".`, summary: `"${query}" (0 matches)`, ok: true };
        }
        const formatted = items
          .map((it) => {
            const frags = (it.text_matches ?? [])
              .map((m) => (m.fragment ?? "").replace(/\s+/g, " ").trim().slice(0, 180))
              .filter(Boolean)
              .join(" | ");
            return frags ? `${it.path}: ${frags}` : it.path;
          })
          .join("\n");
        return {
          output: formatted,
          summary: `"${query}" (${items.length} files)`,
          ok: true,
        };
      }
    }

    // Fallback without GitHub Code Search token: scan up to 8 relevant text files in parallel
    const lowerQ = query.toLowerCase();
    const candidates = meta.tree
      .filter(
        (item) =>
          item.type === "blob" &&
          isLikelyTextPath(item.path) &&
          (item.size ?? 0) < 120_000 &&
          (!pathPrefix || item.path.startsWith(pathPrefix)),
      )
      .sort((a, b) => {
        const aHit = a.path.toLowerCase().includes(lowerQ) ? 0 : 1;
        const bHit = b.path.toLowerCase().includes(lowerQ) ? 0 : 1;
        return aHit - bHit || a.path.length - b.path.length;
      })
      .slice(0, 8);

    const hits: string[] = [];
    await Promise.all(
      candidates.map(async (item) => {
        let text = fileCache.get(item.path);
        if (text === undefined) {
          const encodedPath = item.path.split("/").map(encodeURIComponent).join("/");
          const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(meta.owner)}/${encodeURIComponent(meta.repo)}/${encodeURIComponent(meta.branch)}/${encodedPath}`;
          try {
            const r = await fetch(rawUrl, { signal: AbortSignal.timeout(6000) });
            if (!r.ok) return;
            text = (await r.text()).slice(0, 120_000);
            fileCache.set(item.path, text);
          } catch {
            return;
          }
        }
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(lowerQ)) {
            hits.push(`${item.path}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
            if (hits.length >= 30) break;
          }
        }
      }),
    );

    return {
      output:
        hits.length > 0
          ? hits.slice(0, 30).join("\n")
          : `No matches for "${query}" in scanned files. Try glob() + read_file() on specific files.`,
      summary: `"${query}" (${hits.length} hits)`,
      ok: true,
    };
  }

  return {
    output: `Tool "${toolName}" is not available in read-only analysis mode.`,
    summary: `blocked ${toolName}`,
    ok: false,
  };
}

// ── Gemini API Call ──

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  thought?: boolean;
  thoughtSignature?: string;
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { role?: string; parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { message?: string; code?: number };
}

async function callGemini(
  apiKey: string,
  model: string,
  contents: GeminiContent[],
  allowTools: boolean,
): Promise<GeminiResponse> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents,
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 3072,
    },
  };
  if (allowTools) {
    payload.tools = GEMINI_TOOLS;
  }

  const resp = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
  });

  const data = (await resp.json().catch(() => ({}))) as GeminiResponse;
  if (!resp.ok || data.error) {
    const msg = data.error?.message || `Gemini API returned HTTP ${resp.status}`;
    throw new Error(msg);
  }
  return data;
}

// ── Main Handler ──

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const ip = getClientIp(req);
  const headerCid = sanitizeClientId(req.headers.get("x-openmi-client-id"));

  // GET -> check remaining 48h quota for this IP + browser client_id
  if (req.method === "GET") {
    const quota = await readQuota(ip, headerCid);
    return jsonResponse({ ok: true, ...quota }, 200);
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const geminiApiKey = (Deno.env.get("GEMINI_API_KEY") ?? "").trim();
  if (!geminiApiKey) {
    return jsonResponse(
      { error: "Live analyzer is temporarily unavailable (GEMINI_API_KEY not configured)." },
      503,
    );
  }
  const geminiModel = (Deno.env.get("GEMINI_DEMO_MODEL") ?? DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;

  // Read & validate body
  const rawBody = await req.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonResponse({ error: "Request payload too large." }, 413);
  }
  let body: {
    repo?: string;
    prompt?: string;
    history?: Array<{ role?: string; content?: string }>;
    client_id?: string;
    turnstile_token?: string;
  };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const clientId = sanitizeClientId(body.client_id) || headerCid;
  const rawRepo = typeof body.repo === "string" ? body.repo.trim() : "";
  const parsedRepo = rawRepo ? parseGitHubRepo(rawRepo) : null;
  if (rawRepo && !parsedRepo) {
    return jsonResponse(
      { error: "Please enter a valid public GitHub repository URL (e.g. https://github.com/owner/repo), or leave it blank to chat directly." },
      400,
    );
  }

  const userPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!userPrompt || userPrompt.length > 2000) {
    return jsonResponse(
      { error: "Prompt must be between 1 and 2,000 characters." },
      400,
    );
  }

  // Verify Cloudflare Turnstile (automatically bypassed if admin disabled captcha_enabled)
  const tsCheck = await verifyTurnstileToken(body.turnstile_token, req);
  if (!tsCheck.ok) {
    return jsonResponse({ error: tsCheck.message || "Verification failed." }, 403);
  }

  // Reserve 1 of the 3 prompts (and check 1M token cap + 48h window) atomically in Upstash Redis
  const keys = await getQuotaKeys(ip, clientId);
  const reserve = await redisCmd<number[]>([
    "EVAL",
    RESERVE_TURN_LUA,
    5,
    keys.ipPKey,
    keys.ipTKey,
    keys.cidPKey,
    keys.cidTKey,
    keys.lockKey,
    keys.hasCid,
    MAX_PROMPTS,
    MAX_TOTAL_TOKENS,
    QUOTA_WINDOW_SEC,
    CONCURRENCY_LEASE_SEC,
  ]);

  let currentPromptsUsed = 1;
  let currentTokensUsed = 0;
  let resetAt: number | null = Date.now() + QUOTA_WINDOW_SEC * 1000;

  if (Array.isArray(reserve) && reserve.length >= 4) {
    const code = Number(reserve[0]);
    const usedP = Number(reserve[1]) || 0;
    const usedT = Number(reserve[2]) || 0;
    const ttl = Number(reserve[3]) || QUOTA_WINDOW_SEC;
    resetAt = ttl > 0 ? Date.now() + ttl * 1000 : null;

    if (code === -2) {
      return jsonResponse(
        {
          error: "A chat is already running from your connection. Please wait for it to finish.",
          code: "in_flight",
        },
        429,
      );
    }
    if (code === -1) {
      return jsonResponse(
        {
          error: "You've used all 3 free chats for the 48-hour window. Install Openmi CLI for 1M free starter tokens or BYOK.",
          code: "prompt_limit_reached",
          prompts_used: usedP,
          prompts_limit: MAX_PROMPTS,
          tokens_used: usedT,
          tokens_limit: MAX_TOTAL_TOKENS,
          reset_at: resetAt,
        },
        429,
      );
    }
    if (code === -3) {
      return jsonResponse(
        {
          error: "You've reached the 1,000,000 token cap across your free chats. Install Openmi CLI to continue.",
          code: "token_limit_reached",
          prompts_used: usedP,
          prompts_limit: MAX_PROMPTS,
          tokens_used: usedT,
          tokens_limit: MAX_TOTAL_TOKENS,
          reset_at: resetAt,
        },
        429,
      );
    }
    currentPromptsUsed = usedP;
    currentTokensUsed = usedT;
  }

  // Stream SSE response
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          // client disconnected
        }
      };

      let turnTokens = 0;
      let succeeded = false;

      try {
        const contents: GeminiContent[] = [];

        // Include up to 2 prior turns of concise conversation history
        if (Array.isArray(body.history)) {
          const cleanHistory = body.history
            .filter(
              (m) =>
                (m.role === "user" || m.role === "assistant") &&
                typeof m.content === "string" &&
                m.content.trim().length > 0,
            )
            .slice(-4);
          for (const msg of cleanHistory) {
            contents.push({
              role: msg.role === "assistant" ? "model" : "user",
              parts: [{ text: msg.content!.trim().slice(0, 4000) }],
            });
          }
        }

        let meta: RepoMeta | null = null;
        if (parsedRepo) {
          send({ type: "status", text: `Connecting to github.com/${parsedRepo.owner}/${parsedRepo.repo}...` });
          meta = await fetchRepoMetaAndTree(parsedRepo);

          send({
            type: "repo_meta",
            owner: meta.owner,
            repo: meta.repo,
            branch: meta.branch,
            stars: meta.stars,
            language: meta.language,
            file_count: meta.tree.filter((t) => t.type === "blob").length,
          });

          const topLevel = Array.from(
            new Set(meta.tree.map((t) => (t.path.includes("/") ? `${t.path.split("/")[0]}/` : t.path))),
          )
            .sort()
            .slice(0, 80);

          const repoContext = [
            `Repository: https://github.com/${meta.owner}/${meta.repo} (branch: ${meta.branch})`,
            meta.language ? `Primary language: ${meta.language}` : "",
            meta.description ? `Description: ${meta.description}` : "",
            `Total indexed entries: ${meta.tree.length}${meta.truncated ? " (large repo, tree truncated)" : ""}`,
            `Top-level entries:\n${topLevel.join(", ")}`,
          ]
            .filter(Boolean)
            .join("\n");

          contents.push({
            role: "user",
            parts: [
              {
                text: `[Repository Context]\n${repoContext}\n\n[User Request — Read-Only Analysis, No Code Generation]\n${userPrompt}`,
              },
            ],
          });
        } else {
          send({ type: "status", text: "Thinking..." });
          contents.push({
            role: "user",
            parts: [
              {
                text: `[No GitHub repository attached — Read-Only Analysis & Guidance, No Code Generation]\n${userPrompt}`,
              },
            ],
          });
        }

        const fileCache = new Map<string, string>();
        let finalText = "";
        const maxRounds = meta ? MAX_AGENT_ROUNDS : 1;

        for (let round = 0; round < maxRounds; round++) {
          const remainingBudget = MAX_TOTAL_TOKENS - (currentTokensUsed + turnTokens);
          if (remainingBudget <= 1024) {
            send({
              type: "status",
              text: "Approaching 1M token cap — wrapping up...",
            });
            break;
          }

          const allowTools = Boolean(meta) && round < MAX_AGENT_ROUNDS - 1 && remainingBudget > 8_000;
          const gemResp = await callGemini(geminiApiKey, geminiModel, contents, allowTools);
          const roundTokens = gemResp.usageMetadata?.totalTokenCount ?? 0;
          turnTokens += roundTokens;

          const candidate = gemResp.candidates?.[0];
          const parts = candidate?.content?.parts ?? [];
          if (parts.length === 0) {
            break;
          }

          // Preserve exact model parts (including any thoughtSignature on Gemini 2.5)
          contents.push({ role: "model", parts });

          const functionCalls = meta ? parts.filter((p) => p.functionCall && !p.thought) : [];
          const visibleText = parts
            .filter((p) => typeof p.text === "string" && !p.thought)
            .map((p) => p.text!)
            .join("");

          if (functionCalls.length === 0) {
            finalText = visibleText;
            break;
          }

          // Execute read-only GitHub tools
          const responseParts: GeminiPart[] = [];
          for (const fcPart of functionCalls) {
            const fc = fcPart.functionCall!;
            const args = (fc.args && typeof fc.args === "object" ? fc.args : {}) as Record<string, unknown>;
            send({ type: "tool_call", tool: fc.name, args });

            const result = await executeReadOnlyTool(fc.name, args, meta!, fileCache);
            send({
              type: "tool_result",
              tool: fc.name,
              summary: result.summary,
              ok: result.ok,
            });

            responseParts.push({
              functionResponse: {
                name: fc.name,
                response: {
                  ok: result.ok,
                  result: result.output,
                },
              },
            });
          }

          contents.push({ role: "user", parts: responseParts });
        }

        if (!finalText.trim()) {
          finalText =
            "I finished inspecting the repository but did not receive a final summary. Try narrowing your question to a specific folder or module.";
        }

        // Stream text in smooth chunks for responsive TUI rendering
        const chunkSize = 48;
        for (let i = 0; i < finalText.length; i += chunkSize) {
          send({ type: "text_delta", text: finalText.slice(i, i + chunkSize) });
        }

        succeeded = true;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Analysis failed unexpectedly.";
        send({ type: "error", code: "analysis_failed", message });
      } finally {
        // Record actual tokens consumed and release concurrency lock; refund prompt if it failed before spending tokens
        const refundPrompt = !succeeded && turnTokens === 0 ? 1 : 0;
        const rec = await redisCmd<number[]>([
          "EVAL",
          RECORD_TOKENS_LUA,
          5,
          keys.ipPKey,
          keys.ipTKey,
          keys.cidPKey,
          keys.cidTKey,
          keys.lockKey,
          keys.hasCid,
          turnTokens,
          QUOTA_WINDOW_SEC,
          refundPrompt,
        ]);

        let finalPrompts = succeeded ? currentPromptsUsed : Math.max(0, currentPromptsUsed - refundPrompt);
        let finalTokens = currentTokensUsed + turnTokens;
        if (Array.isArray(rec) && rec.length >= 3) {
          finalPrompts = Number(rec[0]) || finalPrompts;
          finalTokens = Number(rec[1]) || finalTokens;
          const ttl = Number(rec[2]) || 0;
          if (ttl > 0) resetAt = Date.now() + ttl * 1000;
        }

        send({
          type: "done",
          prompts_used: finalPrompts,
          prompts_limit: MAX_PROMPTS,
          tokens_used: finalTokens,
          tokens_limit: MAX_TOTAL_TOKENS,
          turn_tokens: turnTokens,
          reset_at: resetAt,
        });
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      ...CORS_HEADERS,
    },
  });
});
