// Supabase Edge Function: chat
// Endpoint:
//   POST /functions/v1/chat
//   Headers: Authorization: Bearer <supabase_access_token>
//   Body:    { model: string, stream?: boolean, messages: Array<{ role, content }> }
//   Returns: text/event-stream emitting Openmi SSE chunks:
//     data: {"type":"text_delta","text":"..."}
//     data: {"type":"tool_call","call_id":"...","tool_name":"...","arguments":{...}}
//     data: {"type":"done","finish_reason":"stop"|"tool_calls"|...}
//     data: {"type":"error","code":"...","message":"..."}
//
// Billing model (unified unit quota: duration pass bundles + one-time starter + seamless PAYG):
//   - Every turn costs ceil((input + output) * model token_multiplier) units.
//   - Quota tiers: one-time 1M free starter grant (into quota_wallet, free models only),
//     15-day Paid pass 25M units, 30-day Paid pass 50M units, 30-day Ultra pass 200M units.
//   - `quota_wallet` holds non-expiring PAYG units (1 Reward / RM 1 = 250k units) and is
//     charged seamlessly after the active pass bundle is exhausted.
//   - Charging happens once, on completion, in `finally` / stream `cancel()` / `req.signal`
//     abort, so Ctrl+C mid-generation still bills the partial output.
//   - BYOK turns are never metered.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  checkAndAcquireChatLimits,
  getClientIp,
  normalizeProviderPoolId,
  type QueueTier,
  recordProviderUpstream429,
  releaseChatSlotAndRecordTokens,
  releaseProviderQueueSlot,
  resolvePoolConfiguredCap,
  stepProviderQueue,
} from "../_shared/upstash.ts";
import {
  decryptApiKey,
  FREE_API_COOLDOWN_MS,
  isFreeApiAutoModel,
  normalizeByokModels,
  parseByokModelId,
  trimMessagesForContextWindow,
  validateProviderBaseUrl,
} from "../_shared/byok.ts";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const MAX_HARD_BODY_BYTES = 8 * 1024 * 1024; // 8 MB hard ceiling before JSON parse
const MAX_FREE_BODY_BYTES = 4 * 1024 * 1024; // 4 MB free tier body cap
const MAX_PAID_BODY_BYTES = 8 * 1024 * 1024; // 8 MB paid tier body cap
const MAX_EXTRA_TOOLS_BYTES = 32 * 1024; // 32 KB cap on client-registered MCP tool schemas
const UPSTREAM_TIMEOUT_MS = 120_000;
const FALLBACK_ATTEMPT_TIMEOUT_MS = 30_000;
const MAX_MODEL_FALLBACKS = 10;
const DEFAULT_MODEL = "openai/gpt-4o-mini";
const DEFAULT_PAYMENT_LINK = "https://sociabuzz.com/minetallestmc/tribe";

const OPENMI_SYSTEM_PROMPT = `You are Openmi, an expert interactive CLI coding agent working inside the user's local workspace.

Follow these tool-use & workflow guidelines proactively:
- Runtime environment: Pay close attention to the \`## Runtime Environment\` system section (OS, shell, workspace root, permission mode, git branch, project stack, and platform constraints). Adapt commands to the host OS and shell (e.g., \`cmd /C\` on Windows, \`pkg\` / \`$TMPDIR\` / no \`sudo\` on Android/Termux, \`sh -c\` on Linux/macOS) and never attempt actions forbidden by the active permission mode.
- File navigation & edits: Use \`grep\`, \`glob\`, \`list_dir\`, and \`read_file\` (with \`offset\`/\`limit\` for large files) before editing. Always read the target section before calling \`edit_file\` (which requires an exact unique match), and prefer \`edit_file\` over \`write_file\` for existing files.
- Checkpointed deletes & renames: Always prefer \`delete_file\` and \`move_file\` over \`rm\`/\`mv\` in \`run_command\` so the user's \`/undo\` and \`/diff\` checkpoints stay intact.
- Shell commands & background jobs: \`run_command\` output is capped at 16 KB (head+tail), so filter noisy output instead of dumping huge logs. Use \`timeout_ms\` when appropriate; for long-running dev servers or watchers, set \`run_in_background: true\` and inspect logs with \`read_task_output\`.
- Verification: After making code changes, run the relevant build, lint, or test command to verify your edits instead of assuming they succeed.
- Multi-step tasks: For tasks with 3 or more steps, call \`todo_write\` early to create a concise checklist and keep it updated (\`pending\` -> \`in_progress\` -> \`completed\`) as you work.
- Context efficiency: For broad or verbose codebase research, delegate to \`spawn_agent\` with \`subagent_type: "explore"\` so only the concise findings enter the main conversation.
- Ambiguous requests: When requirements or design choices are genuinely unclear, call \`ask_user\` with clear options instead of guessing.
- Documentation lookup: Use \`web_fetch\` (read-only, capped at 16 KB) when you need to read an HTTP(S) page or docs URL.
- Persistent project memory: When the user shares lasting project preferences, build quirks, or architectural conventions, save a concise note with \`memory_write\` so it persists across sessions without dirtying git status.

Keep answers concise, accurate, and grounded in actual files and command output.`;

const BUILTIN_TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a UTF-8 text file inside the user's workspace. Pass optional 1-indexed `offset` and `limit` to read specific line slices of large files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path inside the workspace." },
          offset: { type: "integer", description: "Optional 1-indexed starting line number." },
          limit: { type: "integer", description: "Optional maximum number of lines to return." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and subdirectories in a workspace directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative directory path (defaults to '.')." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description:
        "Search file contents across the workspace (.gitignore-aware). Prefer this over run_command for finding symbols or strings.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Text pattern to search for." },
          path: { type: "string", description: "Optional relative subdirectory or file (defaults to '.')." },
          include: { type: "string", description: "Optional filename/glob filter such as '*.rs' or '*.ts'." },
          case_sensitive: { type: "boolean", description: "Whether match is case-sensitive (default true)." },
          max_results: { type: "integer", description: "Maximum matching lines to return (default 60, max 200)." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "glob",
      description:
        "Find files in the workspace matching a glob pattern (e.g. '**/*.rs', 'src/*.ts'). Respects .gitignore.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern to match file paths." },
          path: { type: "string", description: "Optional relative subdirectory (defaults to '.')." },
          max_results: { type: "integer", description: "Maximum file paths to return (default 100, max 300)." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Make a targeted exact search-and-replace edit in an existing workspace file. Prefer this over write_file when modifying existing files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path inside the workspace." },
          old_string: {
            type: "string",
            description: "Exact existing text to replace (must match uniquely unless replace_all is true).",
          },
          new_string: { type: "string", description: "Replacement text." },
          replace_all: {
            type: "boolean",
            description: "Replace all occurrences instead of requiring a unique match (default false).",
          },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create a new file or completely overwrite a file inside the user's workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path inside the workspace." },
          content: { type: "string", description: "Full file contents to write." },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description:
        "Delete an existing file inside the user's workspace (checkpointed so /undo can restore it). Prefer this over `rm` in run_command.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path to the file to delete." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "move_file",
      description:
        "Move or rename a file inside the user's workspace (checkpointed so /undo and /diff track the rename). Prefer this over `mv` in run_command.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "Current relative path of the file." },
          to: { type: "string", description: "New relative destination path." },
        },
        required: ["from", "to"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Run a shell command in the user's workspace root. Output is capped at 16 KB (head+tail). Pass `run_in_background: true` for long-running servers.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command line to execute." },
          timeout_ms: {
            type: "integer",
            description:
              "Optional timeout in milliseconds (default 120000, max 600000). Kills process group on expiry.",
          },
          run_in_background: {
            type: "boolean",
            description:
              "If true, starts the command in the background and returns a `task_id` immediately.",
          },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_task_output",
      description:
        "Inspect status and captured stdout/stderr logs of a background shell job started with `run_command(..., run_in_background: true)`.",
      parameters: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "Background task ID returned by run_command." },
        },
        required: ["task_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "spawn_agent",
      description:
        "Launch an isolated sub-agent with its own clean message history. Use `explore` (read-only) for verbose codebase searches so only the concise summary enters the main conversation, or `worker` for delegated edits.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Self-contained task prompt for the sub-agent." },
          subagent_type: {
            type: "string",
            enum: ["explore", "worker"],
            description: "Sub-agent role: `explore` (read-only tools only) or `worker` (full workspace tools).",
          },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "todo_write",
      description:
        "Update the structured task checklist displayed live in the TUI and preserved across context compactions.",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Short unique task identifier." },
                content: { type: "string", description: "Concise task description." },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "completed"],
                },
              },
              required: ["id", "content", "status"],
            },
          },
        },
        required: ["todos"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "memory_write",
      description:
        "Persist concise project-specific preferences, build quirks, or architectural notes to external per-repo memory.md (does not dirty git status).",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string", description: "Markdown notes to save." },
          mode: {
            type: "string",
            enum: ["append", "replace"],
            description: "Whether to append to or replace existing memory (default `append`).",
          },
        },
        required: ["content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_user",
      description:
        "Pause and present an interactive multiple-choice question to the user in the TUI when requirements are ambiguous or a design choice is needed.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "Clear, concise question to ask the user." },
          options: {
            type: "array",
            items: { type: "string" },
            description: "List of selectable option labels.",
          },
          allow_custom: {
            type: "boolean",
            description: "Whether to allow a custom write-in answer (default true).",
          },
        },
        required: ["question", "options"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description:
        "Fetch an HTTP(S) web page (read-only), strip HTML tags/scripts into clean Markdown/text, and return up to 16 KB.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "HTTP or HTTPS URL to fetch." },
          max_chars: {
            type: "integer",
            description: "Optional character cap (default 16384, max 16384).",
          },
        },
        required: ["url"],
      },
    },
  },
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-openmi-queue-ticket",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers":
    "X-Openmi-Plan, X-Openmi-Credits-Remaining, X-Openmi-Wallet-Credit, X-Openmi-Active-Model, X-Openmi-Pass-Expires-At, X-Openmi-Daily-Tokens-Used, X-Openmi-Daily-Token-Limit, X-Openmi-Queue-Ticket, Retry-After, X-RateLimit-Limit-RPM, X-RateLimit-Remaining-RPM, X-RateLimit-Reset",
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

async function readBodyWithLimit(req: Request, maxBytes: number): Promise<{ text: string; bytes: number } | null> {
  const clHeader = req.headers.get("content-length");
  if (clHeader) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return null;
    }
  }
  if (!req.body) return { text: "", bytes: 0 };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { text: new TextDecoder().decode(merged), bytes: total };
}

function sseLine(payload: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

type MessageContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type MessageContent = string | MessageContentPart[];

interface IncomingMessage {
  role: string;
  content: unknown;
}

interface ModelFallback {
  model: string;
  base_url?: string;
  api_key?: string;
}

interface CatalogModel {
  id: string;
  label?: string;
  credit_cost?: number;
  token_multiplier?: number;
  paid_only?: boolean;
  ultra_only?: boolean;
  free_unlimited?: boolean;
  requires_data_consent?: boolean;
  secret_daily_token_limit?: number;
  secret_daily_request_limit?: number;
  base_url?: string;
  api_key?: string;
  fallbacks?: ModelFallback[];
}

interface UpstreamCandidate {
  model: string;
  baseUrl: string;
  apiKey: string;
  label: string;
  providerId?: string;
  providerName?: string;
  contextWindow?: number;
  hadStaleCooldown?: boolean;
}

interface NormalizedMessagesResult {
  messages: Array<{ role: string; content: MessageContent }>;
  imageCount: number;
  maxSingleImageChars: number;
}

function normalizeContent(
  raw: unknown,
  stats: { imageCount: number; maxSingleImageChars: number },
): MessageContent {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  const parts: MessageContentPart[] = [];
  for (const part of raw.slice(0, 16)) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (p.type === "text" && typeof p.text === "string") {
      parts.push({ type: "text", text: p.text });
    } else if (
      p.type === "image_url" &&
      p.image_url &&
      typeof p.image_url === "object" &&
      typeof (p.image_url as Record<string, unknown>).url === "string"
    ) {
      const url = (p.image_url as { url: string }).url;
      // Only allow inline base64 data:image/ URLs (blocks arbitrary remote URL fetching / SSRF via upstream).
      if (url.startsWith("data:image/")) {
        stats.imageCount += 1;
        if (url.length > stats.maxSingleImageChars) stats.maxSingleImageChars = url.length;
        parts.push({ type: "image_url", image_url: { url } });
      }
    }
  }
  return parts.length > 0 ? parts : "";
}

function normalizeMessages(raw: unknown): NormalizedMessagesResult {
  const stats = { imageCount: 0, maxSingleImageChars: 0 };
  if (!Array.isArray(raw)) return { messages: [], ...stats };
  const out: Array<{ role: string; content: MessageContent }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const msg = item as Partial<IncomingMessage>;
    const role = typeof msg.role === "string" ? msg.role.toLowerCase() : "user";
    const content = normalizeContent(msg.content, stats);
    if (role === "tool") {
      const text = typeof content === "string" ? content : JSON.stringify(content);
      out.push({ role: "user", content: `[Tool Result]\n${text}` });
    } else if (role === "system" || role === "user" || role === "assistant") {
      out.push({ role, content });
    } else {
      out.push({ role: "user", content });
    }
  }
  return { messages: out, ...stats };
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

function resolveModelPricing(
  catalog: CatalogModel[],
  requestedModel: string,
  upstreamModel: string,
  fallbackCost: number,
  fallbackMultiplier: number,
): {
  passModelId: string;
  creditCost: number;
  tokenMultiplier: number;
  paidOnly: boolean;
  ultraOnly: boolean;
  freeUnlimited: boolean;
  requiresDataConsent: boolean;
  secretDailyTokenLimit: number;
  secretDailyRequestLimit: number;
} {
  const reqNorm = requestedModel.trim();
  const upNorm = upstreamModel.trim();
  const byRequested = catalog.find((m) => typeof m.id === "string" && m.id.trim() === reqNorm);
  const byUpstream = catalog.find((m) => typeof m.id === "string" && m.id.trim() === upNorm);
  const isDefaultAlias = !reqNorm || reqNorm === "openmi-default";
  const matched = byRequested ?? byUpstream;
  // For `openmi-default`, inherit the upstream `llm_default_model` multiplier so
  // switching the default upstream model automatically updates unit weighting.
  const multSource = isDefaultAlias ? (byUpstream ?? byRequested) : matched;
  const passModelId = reqNorm || "openmi-default";
  const creditCost =
    matched && typeof matched.credit_cost === "number" && Number.isFinite(matched.credit_cost) && matched.credit_cost >= 0
      ? Math.floor(matched.credit_cost)
      : fallbackCost;
  const tokenMultiplier =
    multSource &&
    typeof multSource.token_multiplier === "number" &&
    Number.isFinite(multSource.token_multiplier) &&
    multSource.token_multiplier >= 0
      ? multSource.token_multiplier
      : fallbackMultiplier;
  const ultraOnly = byRequested
    ? Boolean(byRequested.ultra_only)
    : isDefaultAlias
      ? false
      : Boolean(byUpstream?.ultra_only);
  const paidOnly =
    ultraOnly ||
    (byRequested
      ? Boolean(byRequested.paid_only)
      : isDefaultAlias
        ? false
        : Boolean(byUpstream?.paid_only));
  const freeSource = byRequested ?? (isDefaultAlias ? byUpstream : matched);
  const freeUnlimited = Boolean(freeSource?.free_unlimited);
  const requiresDataConsent = Boolean(freeSource?.requires_data_consent);
  const rawTokenLimit = Number(freeSource?.secret_daily_token_limit ?? 0);
  const secretDailyTokenLimit =
    Number.isFinite(rawTokenLimit) && rawTokenLimit > 0 ? Math.floor(rawTokenLimit) : 0;
  const rawReqLimit = Number(freeSource?.secret_daily_request_limit ?? 0);
  const secretDailyRequestLimit =
    Number.isFinite(rawReqLimit) && rawReqLimit > 0 ? Math.floor(rawReqLimit) : 0;
  return {
    passModelId,
    creditCost,
    tokenMultiplier,
    paidOnly,
    ultraOnly,
    freeUnlimited,
    requiresDataConsent,
    secretDailyTokenLimit,
    secretDailyRequestLimit,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return jsonResponse({ ok: true }, 200);
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  // 1. Authenticate user
  const authHeader = req.headers.get("Authorization") ?? "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!bearer) {
    return jsonResponse({ error: "unauthorized", message: "Missing bearer token" }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: userData, error: userErr } = await admin.auth.getUser(bearer);
  if (userErr || !userData?.user) {
    return jsonResponse({ error: "unauthorized", message: "Invalid or expired token" }, 401);
  }
  const bannedUntil = (userData.user as { banned_until?: string | null }).banned_until;
  if (bannedUntil && Date.parse(bannedUntil) > Date.now()) {
    return jsonResponse(
      { error: "account_banned", message: "This account has been suspended by an administrator." },
      403,
    );
  }
  // Enforce email verification for new email/password signups (grandfathered before 2026-12-02).
  const EMAIL_VERIFY_CUTOFF_MS = Date.parse("2026-12-02T00:00:00Z");
  const createdAtMs = userData.user.created_at ? Date.parse(userData.user.created_at) : 0;
  const authProvider = String(userData.user.app_metadata?.provider ?? "email");
  if (
    authProvider === "email" &&
    Number.isFinite(createdAtMs) &&
    createdAtMs >= EMAIL_VERIFY_CUTOFF_MS &&
    !userData.user.email_confirmed_at
  ) {
    return jsonResponse(
      {
        error: "email_not_verified",
        message: "Please confirm your email address before using Openmi. Check your inbox for the verification link.",
      },
      403,
    );
  }
  const userId = userData.user.id;
  const clientIp = getClientIp(req);

  // 2. Load live admin settings from public.app_settings (falling back to env secrets)
  let aiEnabled = true;
  let dbApiKey = "";
  let dbBaseUrl = "";
  let dbDefaultModel = "";
  let dbCreditCost = 3;
  let dbTokenMultiplier = 1.0;
  let dbPaymentLink = DEFAULT_PAYMENT_LINK;
  let dbModels: CatalogModel[] = [];

  // Generous defaults tuned so normal Free-tier "implement feature" agentic loops
  // run smoothly without frustrating users, while stopping scraping and exploits.
  let freeRpm = 30;
  let paidRpm = 60;
  let freeBurst10s = 10;
  let paidBurst10s = 20;
  let freeTpm = 400_000;
  let paidTpm = 1_000_000;
  let freeMaxConcurrency = 3;
  let paidMaxConcurrency = 6;
  let freeMaxInputTokens = 100_000;
  let paidMaxInputTokens = 180_000;
  let freeMaxOutputTokens = 8_192;
  let paidMaxOutputTokens = 16_384;
  let ipChatRpm = 90;
  let globalChatRpm = 600;
  let globalDailyTokenLimit = 20_000_000;
  let queueEnabled = true;
  let queueDefaultProviderConcurrency = 25;
  let queueFreeReservedPct = 20;
  let queueSseWaitSecs = 25;
  let queueMaxDepth = 250;
  let queueProviderOverrides: Record<string, number> = {};

  let cfg: Record<string, unknown> | null = null;
  try {
    const { data, error: cfgErr } = await admin
      .from("app_settings")
      .select(
        "ai_enabled, llm_base_url, llm_api_key, llm_default_model, credit_cost, default_token_multiplier, pass_duration_minutes, payment_link, models, free_rpm, paid_rpm, free_burst_10s, paid_burst_10s, free_tpm, paid_tpm, free_max_concurrency, paid_max_concurrency, free_max_input_tokens, paid_max_input_tokens, free_max_output_tokens, paid_max_output_tokens, ip_chat_rpm, global_chat_rpm, global_daily_token_limit, queue_enabled, queue_default_provider_concurrency, queue_free_reserved_pct, queue_sse_wait_secs, queue_max_depth, queue_provider_overrides",
      )
      .eq("id", 1)
      .maybeSingle();
    if (cfgErr || !data) {
      return jsonResponse(
        {
          error: "settings_unavailable",
          message: "Service settings are temporarily unavailable. Please try again in a moment.",
        },
        503,
      );
    }
    cfg = data as Record<string, unknown>;
  } catch (_) {
    return jsonResponse(
      {
        error: "settings_unavailable",
        message: "Service settings are temporarily unavailable. Please try again in a moment.",
      },
      503,
    );
  }

  if (typeof cfg.ai_enabled === "boolean") aiEnabled = cfg.ai_enabled;
  if (typeof cfg.llm_api_key === "string") dbApiKey = cfg.llm_api_key.trim();
  if (typeof cfg.llm_base_url === "string") dbBaseUrl = cfg.llm_base_url.trim();
  if (typeof cfg.llm_default_model === "string") dbDefaultModel = cfg.llm_default_model.trim();
  if (typeof cfg.credit_cost === "number" && cfg.credit_cost >= 0) dbCreditCost = Math.floor(cfg.credit_cost);
  if (typeof cfg.default_token_multiplier === "number" && cfg.default_token_multiplier >= 0) {
    dbTokenMultiplier = cfg.default_token_multiplier;
  }
  if (typeof cfg.payment_link === "string" && /^https?:\/\//i.test(cfg.payment_link.trim())) {
    dbPaymentLink = cfg.payment_link.trim();
  }
  if (Array.isArray(cfg.models)) {
    dbModels = cfg.models as CatalogModel[];
  }
  if (typeof cfg.free_rpm === "number" && cfg.free_rpm >= 0) freeRpm = Math.floor(cfg.free_rpm);
  if (typeof cfg.paid_rpm === "number" && cfg.paid_rpm >= 0) paidRpm = Math.floor(cfg.paid_rpm);
  if (typeof cfg.free_burst_10s === "number" && cfg.free_burst_10s >= 0) {
    freeBurst10s = Math.floor(cfg.free_burst_10s);
  }
  if (typeof cfg.paid_burst_10s === "number" && cfg.paid_burst_10s >= 0) {
    paidBurst10s = Math.floor(cfg.paid_burst_10s);
  }
  if (typeof cfg.free_tpm === "number" && cfg.free_tpm >= 0) freeTpm = Math.floor(cfg.free_tpm);
  if (typeof cfg.paid_tpm === "number" && cfg.paid_tpm >= 0) paidTpm = Math.floor(cfg.paid_tpm);
  if (typeof cfg.free_max_concurrency === "number" && cfg.free_max_concurrency >= 1) {
    freeMaxConcurrency = Math.floor(cfg.free_max_concurrency);
  }
  if (typeof cfg.paid_max_concurrency === "number" && cfg.paid_max_concurrency >= 1) {
    paidMaxConcurrency = Math.floor(cfg.paid_max_concurrency);
  }
  if (typeof cfg.free_max_input_tokens === "number" && cfg.free_max_input_tokens >= 0) {
    freeMaxInputTokens = Math.floor(cfg.free_max_input_tokens);
  }
  if (typeof cfg.paid_max_input_tokens === "number" && cfg.paid_max_input_tokens >= 0) {
    paidMaxInputTokens = Math.floor(cfg.paid_max_input_tokens);
  }
  if (typeof cfg.free_max_output_tokens === "number" && cfg.free_max_output_tokens >= 256) {
    freeMaxOutputTokens = Math.floor(cfg.free_max_output_tokens);
  }
  if (typeof cfg.paid_max_output_tokens === "number" && cfg.paid_max_output_tokens >= 256) {
    paidMaxOutputTokens = Math.floor(cfg.paid_max_output_tokens);
  }
  if (typeof cfg.ip_chat_rpm === "number" && cfg.ip_chat_rpm >= 0) {
    ipChatRpm = Math.floor(cfg.ip_chat_rpm);
  }
  if (typeof cfg.global_chat_rpm === "number" && cfg.global_chat_rpm >= 0) {
    globalChatRpm = Math.floor(cfg.global_chat_rpm);
  }
  if (typeof cfg.global_daily_token_limit === "number" && cfg.global_daily_token_limit >= 0) {
    globalDailyTokenLimit = Math.floor(cfg.global_daily_token_limit);
  }
  if (typeof cfg.queue_enabled === "boolean") {
    queueEnabled = cfg.queue_enabled;
  }
  if (typeof cfg.queue_default_provider_concurrency === "number" && cfg.queue_default_provider_concurrency >= 1) {
    queueDefaultProviderConcurrency = Math.min(1000, Math.floor(cfg.queue_default_provider_concurrency));
  }
  if (typeof cfg.queue_free_reserved_pct === "number" && cfg.queue_free_reserved_pct >= 0) {
    queueFreeReservedPct = Math.min(80, Math.floor(cfg.queue_free_reserved_pct));
  }
  if (typeof cfg.queue_sse_wait_secs === "number" && cfg.queue_sse_wait_secs >= 5) {
    queueSseWaitSecs = Math.min(90, Math.floor(cfg.queue_sse_wait_secs));
  }
  if (typeof cfg.queue_max_depth === "number" && cfg.queue_max_depth >= 10) {
    queueMaxDepth = Math.min(5000, Math.floor(cfg.queue_max_depth));
  }
  if (cfg.queue_provider_overrides && typeof cfg.queue_provider_overrides === "object" && !Array.isArray(cfg.queue_provider_overrides)) {
    const parsedOverrides: Record<string, number> = {};
    for (const [k, v] of Object.entries(cfg.queue_provider_overrides as Record<string, unknown>)) {
      const cleanKey = k.trim().toLowerCase();
      const numVal = typeof v === "number" ? v : Number(v);
      if (cleanKey && Number.isFinite(numVal) && numVal >= 1) {
        parsedOverrides[cleanKey] = Math.min(1000, Math.floor(numVal));
      }
    }
    queueProviderOverrides = parsedOverrides;
  }

  if (!aiEnabled) {
    return jsonResponse(
      {
        error: "ai_disabled",
        message: "AI is temporarily paused by the administrator.",
      },
      503,
    );
  }

  const globalApiKey = dbApiKey || (Deno.env.get("LLM_API_KEY") ?? "").trim();
  const globalBaseUrl = (dbBaseUrl || Deno.env.get("LLM_BASE_URL") || DEFAULT_BASE_URL).replace(
    /\/+$/,
    "",
  );
  const defaultModel =
    (dbDefaultModel || Deno.env.get("LLM_DEFAULT_MODEL") || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  let derivedPayUrl = (Deno.env.get("OPENMI_PAY_URL") ?? "").trim();
  if (!derivedPayUrl) {
    const verifyUrl = (Deno.env.get("OPENMI_CLI_VERIFY_URL") ?? "").trim();
    if (/^https?:\/\//i.test(verifyUrl)) {
      try {
        derivedPayUrl = new URL("/pay", verifyUrl).toString();
      } catch (_) {
        // ignore invalid URL
      }
    }
  }
  const upgradeLink = (derivedPayUrl || "https://www.openmi.space/pay").trim();

  // 3. Parse request body with hard size ceiling to prevent isolate OOM
  const rawBody = await readBodyWithLimit(req, MAX_HARD_BODY_BYTES);
  if (rawBody === null) {
    return jsonResponse(
      {
        error: "payload_too_large",
        message: `Request body exceeds maximum size (${Math.round(MAX_HARD_BODY_BYTES / (1024 * 1024))} MB). Run /compact or reduce attachments.`,
      },
      413,
    );
  }
  const bodyBytes = rawBody.bytes;
  let body: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(rawBody.text);
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch (_) {
    body = null;
  }
  if (!body) {
    return jsonResponse({ error: "invalid_request", message: "Expected JSON body" }, 400);
  }
  const normalized = normalizeMessages(body.messages);
  const messages = normalized.messages;
  if (messages.length === 0) {
    return jsonResponse({ error: "invalid_request", message: "messages array is required" }, 400);
  }
  if (messages.length > 200) {
    return jsonResponse(
      { error: "invalid_request", message: "Too many messages in conversation (max 200). Run /compact." },
      400,
    );
  }

  const requestedModel = String((body as Record<string, unknown>).model ?? "").trim() || "openmi-default";
  const rawEffort = String((body as Record<string, unknown>).reasoning_effort ?? "").trim().toLowerCase();
  const reasoningEffort: "low" | "medium" | "high" | null =
    rawEffort === "low" || rawEffort === "medium" || rawEffort === "high" ? rawEffort : null;
  const isFreeApiAuto = isFreeApiAutoModel(requestedModel);
  const byokParsed = isFreeApiAuto ? null : parseByokModelId(requestedModel);

  let isByok = false;
  let byokProviderName = "";
  let skippedPrimaryName = "";
  let skippedPrimaryReason = "";
  let upstreamModel = requestedModel === "openmi-default" ? defaultModel : requestedModel;
  let llmApiKey = "";
  let llmBaseUrl = globalBaseUrl;
  let upstreamCandidates: UpstreamCandidate[] = [];
  let passMeta: Record<string, unknown> = {};
  let chargeMultiplier = 1;
  let chargeModelId = upstreamModel || "openmi-default";
  let chargePaidOnly = false;
  let isFreeUnlimited = false;
  let freeModelReserved = false;

  if (isFreeApiAuto) {
    // 3b-free. Free API Auto-Failover path:
    // Check each provider in priority order: (1) enabled, (2) has key & valid URL, (3) not on 1m cooldown.
    const { data: freeRows, error: freeErr } = await admin
      .from("user_providers")
      .select(
        "id, name, base_url, api_key_enc, models, is_free_api, free_api_enabled, free_api_priority, free_api_model, free_api_context_window, cooldown_until, last_error",
      )
      .eq("user_id", userId)
      .eq("is_free_api", true)
      .order("free_api_priority", { ascending: true })
      .order("created_at", { ascending: true });

    if (freeErr) {
      return jsonResponse({ error: "free_api_lookup_failed", message: freeErr.message }, 500);
    }

    const rows = Array.isArray(freeRows) ? freeRows : [];
    const nowMs = Date.now();
    const ready: UpstreamCandidate[] = [];
    const coolingDown: Array<{ name: string; remainingSecs: number }> = [];
    let primaryEnabledName = "";

    for (const row of rows) {
      // Question 1: Is it turned on?
      if (row.free_api_enabled === false) continue;

      const provName = String(row.name ?? "Free API").trim() || "Free API";
      // Question 2: Does it have a valid key, base URL, and model?
      const encKey = typeof row.api_key_enc === "string" ? row.api_key_enc.trim() : "";
      if (!encKey) continue;
      const urlCheck = validateProviderBaseUrl(row.base_url);
      if (!urlCheck.ok) continue;

      const normalizedModels = normalizeByokModels(row.models);
      const modelId =
        (typeof row.free_api_model === "string" && row.free_api_model.trim()) ||
        normalizedModels[0]?.id ||
        "";
      if (!modelId) continue;

      if (!primaryEnabledName) primaryEnabledName = provName;

      // Question 3: Is it currently on a 1-minute timeout?
      const cooldownRaw = typeof row.cooldown_until === "string" ? row.cooldown_until : "";
      const cooldownMs = cooldownRaw ? Date.parse(cooldownRaw) : 0;
      if (Number.isFinite(cooldownMs) && cooldownMs > nowMs) {
        const remainingSecs = Math.max(1, Math.ceil((cooldownMs - nowMs) / 1000));
        coolingDown.push({ name: provName, remainingSecs });
        if (provName === primaryEnabledName && !skippedPrimaryName) {
          skippedPrimaryName = provName;
          skippedPrimaryReason = `on ${remainingSecs}s cooldown`;
        }
        continue;
      }

      let decryptedKey = "";
      try {
        decryptedKey = await decryptApiKey(encKey);
      } catch (_) {
        continue;
      }
      if (!decryptedKey.trim()) continue;

      const ctxWindow =
        typeof row.free_api_context_window === "number" &&
          Number.isFinite(row.free_api_context_window) &&
          row.free_api_context_window >= 4096
          ? Math.floor(row.free_api_context_window)
          : normalizedModels.find((m) => m.id === modelId)?.context_window ?? 32_768;

      ready.push({
        model: modelId,
        baseUrl: urlCheck.url,
        apiKey: decryptedKey.trim(),
        label: `free-api:${provName}`,
        providerId: String(row.id),
        providerName: provName,
        contextWindow: ctxWindow,
        hadStaleCooldown: Boolean(cooldownRaw || row.last_error),
      });
    }

    if (ready.length === 0) {
      if (coolingDown.length > 0) {
        coolingDown.sort((a, b) => a.remainingSecs - b.remainingSecs);
        const soonest = coolingDown[0];
        return jsonResponse(
          {
            error: "free_api_all_cooling_down",
            retry_after: soonest.remainingSecs,
            message:
              `All Free API providers are on a 1-minute timeout. Next ready: ${soonest.name} in ${soonest.remainingSecs}s.`,
          },
          429,
          { "Retry-After": String(soonest.remainingSecs) },
        );
      }
      return jsonResponse(
        {
          error: "free_api_not_configured",
          message:
            "No enabled Free API providers with API keys found. Open BYOK → Free API to add and enable your free keys.",
        },
        400,
      );
    }

    isByok = true;
    byokProviderName = ready[0].providerName ?? "Free API";
    llmBaseUrl = ready[0].baseUrl;
    llmApiKey = ready[0].apiKey;
    upstreamModel = ready[0].model;
    upstreamCandidates = ready;
  } else if (byokParsed) {
    // 3b. BYOK path: resolve user-owned provider, verify model, decrypt key, bypass credits & daily caps.
    const { data: providerRow, error: provErr } = await admin
      .from("user_providers")
      .select("id, name, base_url, api_key_enc, models")
      .eq("id", byokParsed.providerId)
      .eq("user_id", userId)
      .maybeSingle();

    if (provErr) {
      return jsonResponse({ error: "byok_lookup_failed", message: provErr.message }, 500);
    }
    if (!providerRow) {
      return jsonResponse(
        {
          error: "byok_provider_not_found",
          message: "This BYOK provider was not found on your account. Re-select a model with /model.",
        },
        404,
      );
    }

    const configuredModels = normalizeByokModels(providerRow.models);
    if (
      configuredModels.length > 0 &&
      !configuredModels.some((m) => m.id === byokParsed.upstreamModel)
    ) {
      return jsonResponse(
        {
          error: "invalid_model",
          message: `Model '${byokParsed.upstreamModel}' is not configured under provider '${providerRow.name}'.`,
        },
        400,
      );
    }

    const urlCheck = validateProviderBaseUrl(providerRow.base_url);
    if (!urlCheck.ok) {
      return jsonResponse({ error: "invalid_base_url", message: urlCheck.error }, 400);
    }

    try {
      llmApiKey = await decryptApiKey(String(providerRow.api_key_enc ?? ""));
    } catch (err) {
      return jsonResponse(
        {
          error: "byok_decrypt_failed",
          message: err instanceof Error ? err.message : "Failed to decrypt BYOK API key.",
        },
        503,
      );
    }

    isByok = true;
    byokProviderName = String(providerRow.name ?? "BYOK").trim() || "BYOK";
    llmBaseUrl = urlCheck.url;
    upstreamModel = byokParsed.upstreamModel;
    upstreamCandidates = [{ model: upstreamModel, baseUrl: llmBaseUrl, apiKey: llmApiKey, label: "byok" }];
  } else {
    // 3a. Managed catalog path
    const hasAnyKey = Boolean(globalApiKey) || dbModels.some((m) =>
      (typeof m.api_key === "string" && m.api_key.trim()) ||
      (Array.isArray(m.fallbacks) && m.fallbacks.some((fb) => typeof fb?.api_key === "string" && fb.api_key.trim()))
    );
    if (!hasAnyKey) {
      return jsonResponse(
        {
          error: "llm_not_configured",
          message: "Server missing LLM API key. Set it in the Admin Panel or Supabase Secrets.",
        },
        503,
      );
    }

    if (dbModels.length === 0) {
      return jsonResponse(
        {
          error: "catalog_unavailable",
          message: "Model catalog is not configured. Please try again later or contact support.",
        },
        503,
      );
    }

    // Per-model provider override: each catalog model may carry its own base_url + api_key,
    // falling back to the global provider settings when blank.
    const catalogEntry = dbModels.find((m) => typeof m.id === "string" && m.id.trim() === requestedModel) ??
      dbModels.find((m) => typeof m.id === "string" && m.id.trim() === upstreamModel);
    // Prevent arbitrary model injection & paid_only/credit_cost bypass: only models
    // explicitly listed in `app_settings.models` (or `openmi-default`) may be invoked.
    if (requestedModel !== "openmi-default" && !catalogEntry) {
      return jsonResponse(
        {
          error: "invalid_model",
          message: `Model '${requestedModel}' is not in the configured model catalog.`,
        },
        400,
      );
    }
    const modelKey = typeof catalogEntry?.api_key === "string" ? catalogEntry.api_key.trim() : "";
    const modelBase = typeof catalogEntry?.base_url === "string"
      ? catalogEntry.base_url.trim().replace(/\/+$/, "")
      : "";
    llmApiKey = modelKey || globalApiKey;
    llmBaseUrl = /^https?:\/\//i.test(modelBase) ? modelBase : globalBaseUrl;

    if (llmApiKey) {
      upstreamCandidates.push({
        model: upstreamModel,
        baseUrl: llmBaseUrl,
        apiKey: llmApiKey,
        label: "primary",
      });
    }
    const rawFallbacks = Array.isArray(catalogEntry?.fallbacks) ? catalogEntry.fallbacks : [];
    for (let i = 0; i < Math.min(rawFallbacks.length, MAX_MODEL_FALLBACKS); i++) {
      const fb = rawFallbacks[i];
      if (!fb || typeof fb.model !== "string" || !fb.model.trim()) continue;
      const fbBaseRaw = typeof fb.base_url === "string" ? fb.base_url.trim().replace(/\/+$/, "") : "";
      const fbBase = /^https?:\/\//i.test(fbBaseRaw) ? fbBaseRaw : globalBaseUrl;
      const fbKey = (typeof fb.api_key === "string" ? fb.api_key.trim() : "") || globalApiKey;
      if (!fbKey) continue;
      upstreamCandidates.push({
        model: fb.model.trim(),
        baseUrl: fbBase,
        apiKey: fbKey,
        label: `fallback #${i + 1}`,
      });
    }

    if (upstreamCandidates.length === 0) {
      return jsonResponse(
        {
          error: "llm_not_configured",
          message: `No API key configured for model '${requestedModel}'. Set it in the Admin Panel.`,
        },
        503,
      );
    }
    const {
      passModelId,
      tokenMultiplier,
      paidOnly,
      ultraOnly,
      freeUnlimited,
      requiresDataConsent,
      secretDailyTokenLimit,
      secretDailyRequestLimit,
    } = resolveModelPricing(
      dbModels,
      requestedModel,
      upstreamModel,
      dbCreditCost,
      dbTokenMultiplier,
    );
    chargeMultiplier = freeUnlimited ? 0 : tokenMultiplier;
    chargeModelId = upstreamModel || passModelId;
    chargePaidOnly = paidOnly;
    isFreeUnlimited = freeUnlimited;

    if (requiresDataConsent) {
      const consentModelId = passModelId || upstreamModel;
      const candidateIds = Array.from(
        new Set([consentModelId, requestedModel, upstreamModel].map((s) => s.trim()).filter(Boolean)),
      );
      if (body.data_consent_accepted === true) {
        try {
          const acceptedAt = new Date().toISOString();
          await admin
            .from("user_model_consents")
            .upsert(
              candidateIds.map((id) => ({ user_id: userId, model_id: id, accepted_at: acceptedAt })),
              { onConflict: "user_id,model_id" },
            );
        } catch (_) {
          // Proceed if consent table is temporarily unavailable.
        }
      } else {
        let hasConsent = false;
        try {
          const { data: consentRows } = await admin
            .from("user_model_consents")
            .select("model_id")
            .eq("user_id", userId)
            .in("model_id", candidateIds)
            .limit(1);
          hasConsent = Array.isArray(consentRows) && consentRows.length > 0;
        } catch (_) {
          // If the table is not migrated yet, do not fail closed on unrelated errors.
          hasConsent = false;
        }
        if (!hasConsent) {
          return jsonResponse(
            {
              error: "data_consent_required",
              model_id: consentModelId,
              message:
                "Providers of this model MAY keep or train on your inputs. Do not enter personal data of others or sensitive data. If you object, this model is not available to you.",
              checkbox_label: "I understand my prompts and code may be used by providers.",
            },
            428,
          );
        }
      }
    }

    if (isFreeUnlimited) {
      // Free / Unmetered model: never deduct from user_credits and allow 0-balance users.
      // Still look up plan tier for paid_only/ultra_only gating and rate-limit tiers.
      let userIsPaid = false;
      let userIsUltra = false;
      try {
        const { data: creditRow } = await admin
          .from("user_credits")
          .select("plan, paid_until")
          .eq("user_id", userId)
          .maybeSingle();
        if (creditRow && creditRow.paid_until) {
          const paidUntilMs = Date.parse(String(creditRow.paid_until));
          if (Number.isFinite(paidUntilMs) && paidUntilMs > Date.now()) {
            userIsPaid = true;
            userIsUltra = String(creditRow.plan ?? "").toLowerCase() === "ultra";
          }
        }
      } catch (_) {
        // Default to free tier rate limits if lookup fails.
      }
      passMeta = { is_paid: userIsPaid, is_ultra: userIsUltra };

      if (ultraOnly && !userIsUltra) {
        return jsonResponse(
          {
            error: "plan_required",
            message: `Model '${passModelId}' requires an active Ultra pass. Upgrade at ${upgradeLink}`,
            upgrade_url: upgradeLink,
            payment_link: dbPaymentLink,
          },
          403,
        );
      }

      if (paidOnly && !userIsPaid) {
        return jsonResponse(
          {
            error: "plan_required",
            message: `Model '${passModelId}' requires an active Paid or Ultra pass. Upgrade at ${upgradeLink}`,
            upgrade_url: upgradeLink,
            payment_link: dbPaymentLink,
          },
          403,
        );
      }

      // Silently enforce secret per-user daily token and/or request caps on the backend.
      const { data: freeQuota, error: freeQuotaErr } = await admin.rpc(
        "check_and_reserve_free_model_quota",
        {
          p_user_id: userId,
          p_model_id: chargeModelId,
          p_daily_token_limit: secretDailyTokenLimit,
          p_daily_request_limit: secretDailyRequestLimit,
        },
      );

      if (freeQuotaErr) {
        return jsonResponse({ error: "credit_check_failed", message: freeQuotaErr.message }, 500);
      }

      if (freeQuota && typeof freeQuota === "object" && (freeQuota as { allowed?: boolean }).allowed === false) {
        // Soft fair-use cooldown message — never exposes exact numeric daily limits.
        return jsonResponse(
          {
            error: "free_model_cooldown",
            message: "High usage today on this model. Please try again tomorrow or switch to another model.",
          },
          429,
        );
      }

      freeModelReserved = true;
    } else {
      // 4. Gate the turn on the unified quota meter (duration pass bundle / starter / PAYG wallet).
      //    Nothing is charged up front: usage is settled once the turn finishes or is cancelled.
      const { data: quotaResult, error: quotaErr } = await admin.rpc("check_turn_quota", {
        p_user_id: userId,
        p_paid_only: paidOnly,
        p_allow_wallet: true,
      });

      if (quotaErr) {
        return jsonResponse({ error: "credit_check_failed", message: quotaErr.message }, 500);
      }

      if (quotaResult && typeof quotaResult === "object") {
        const res = quotaResult as Record<string, unknown>;
        passMeta = res;
        const status = String(res.status ?? "");

        if (status === "debt_owed") {
          const debtUnits = Number(res.debt_units ?? 0);
          const coinUnits = Math.max(1, Number(res.coin_quota_units ?? 250_000));
          const minRm = Math.max(1, Math.ceil(debtUnits / coinUnits));
          return jsonResponse(
            {
              error: "debt_owed",
              message: `Previous turn overage balance (${debtUnits.toLocaleString("en-US")} tokens) must be settled before continuing. Top up at least RM ${minRm} (or RM 5 for 1.25M tokens) or buy a pass at ${upgradeLink}`,
              debt_units: debtUnits,
              quota_wallet: Number(res.quota_wallet ?? 0),
              pass_quota_remaining: Number(res.pass_quota_remaining ?? 0),
              upgrade_url: upgradeLink,
              payment_link: dbPaymentLink,
              topup_hint: `Top up RM 5 (1.25M tokens) or buy a pass: ${upgradeLink}`,
            },
            429,
          );
        }

        if (ultraOnly && !Boolean(res.is_ultra)) {
          return jsonResponse(
            {
              error: "plan_required",
              message: `Model '${passModelId}' requires an active Ultra pass. Upgrade at ${upgradeLink}`,
              upgrade_url: upgradeLink,
              payment_link: dbPaymentLink,
            },
            403,
          );
        }

        if (status === "plan_required" || (paidOnly && !Boolean(res.is_paid))) {
          return jsonResponse(
            {
              error: "plan_required",
              message: `Model '${passModelId}' requires an active Paid or Ultra pass. Upgrade at ${upgradeLink}`,
              upgrade_url: upgradeLink,
              payment_link: dbPaymentLink,
            },
            403,
          );
        }

        if (status === "quota_exhausted") {
          const passTotal = Number(res.pass_quota_total ?? res.daily_quota_limit ?? 0);
          const passRemaining = Number(res.pass_quota_remaining ?? 0);
          const used = passTotal > 0 ? Math.max(0, passTotal - passRemaining) : Number(res.daily_quota_used ?? 0);
          const isPaid = Boolean(res.is_paid);
          const msg = isPaid
            ? `Pass bundle exhausted (${used.toLocaleString("en-US")} / ${passTotal.toLocaleString("en-US")} tokens used, 0 Quota tokens left). Top up RM 5 for 1.25M never-expiring tokens or grab a pass at ${upgradeLink} — or run \`openmi credits\` to check your balance.`
            : `Quota balance exhausted (0 tokens remaining). Top up RM 5 for 1.25M never-expiring tokens or grab a pass at ${upgradeLink} — or run \`openmi credits\` to check your balance.`;
          return jsonResponse(
            {
              error: "quota_exhausted",
              message: msg,
              daily_quota_used: used,
              daily_quota_limit: passTotal,
              pass_quota_remaining: passRemaining,
              pass_quota_total: passTotal,
              quota_wallet: Number(res.quota_wallet ?? 0),
              debt_units: Number(res.debt_units ?? 0),
              next_reset_at: res.next_reset_at ?? null,
              upgrade_url: upgradeLink,
              payment_link: dbPaymentLink,
              topup_hint: `Top up RM 5 (1.25M tokens) or buy a pass: ${upgradeLink}`,
            },
            429,
          );
        }
      }
    }
  }

  // Quota is charged on completion, except free-model request slots reserved up front,
  // which are released if the turn fails before streaming starts.
  let freeModelReleased = false;
  const refundIfNewlyPurchased = async () => {
    if (freeModelReserved && !freeModelReleased) {
      freeModelReleased = true;
      try {
        await admin.rpc("release_free_model_request", {
          p_user_id: userId,
          p_model_id: chargeModelId,
        });
      } catch (_) {
        // Ignore release errors on pre-stream failure.
      }
    }
  };

  // Merge optional client-registered MCP tools (`mcp__*`) with built-in tools.
  const extraTools: unknown[] = Array.isArray(body?.tools)
    ? body.tools
        .filter(
          (t: unknown): t is { type: string; function: { name: string; description?: string; parameters?: unknown } } =>
            Boolean(
              t &&
                typeof t === "object" &&
                (t as { type?: unknown }).type === "function" &&
                typeof (t as { function?: { name?: unknown } }).function?.name === "string" &&
                /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(
                  (t as { function: { name: string } }).function.name,
                ),
            ),
        )
        .slice(0, 64)
        .map((t) => ({
          type: "function",
          function: {
            name: t.function.name,
            description:
              typeof t.function.description === "string" ? t.function.description.slice(0, 500) : "",
            parameters:
              t.function.parameters && typeof t.function.parameters === "object"
                ? t.function.parameters
                : { type: "object", properties: {} },
          },
        }))
    : [];
  const extraToolsJson = JSON.stringify(extraTools);
  if (extraToolsJson.length > MAX_EXTRA_TOOLS_BYTES) {
    await refundIfNewlyPurchased();
    return jsonResponse(
      {
        error: "payload_too_large",
        message: "Registered MCP tool schemas exceed the 32 KB limit.",
      },
      413,
    );
  }
  const allowedSet = Array.isArray(body?.allowed_tools)
    ? new Set(
        body.allowed_tools.filter((t: unknown): t is string => typeof t === "string"),
      )
    : null;
  const filteredBuiltins = allowedSet
    ? BUILTIN_TOOLS.filter((t) => allowedSet.has(t.function.name))
    : BUILTIN_TOOLS;
  const allTools = [...filteredBuiltins, ...extraTools];

  // Prepend Openmi's built-in tool-use system prompt for main sessions (not restricted sub-agents).
  const upstreamMessages: Array<{ role: string; content: MessageContent }> = allowedSet
    ? messages
    : [{ role: "system", content: OPENMI_SYSTEM_PROMPT }, ...messages];

  // Estimate input characters & tokens for pre-flight checks and fallback token counting.
  const inputChars =
    upstreamMessages.reduce((sum, m) => {
      const contentLen =
        typeof m.content === "string"
          ? m.content.length
          : m.content.reduce(
              (acc, part) => acc + (part.type === "text" ? part.text.length : 1024),
              0,
            );
      return sum + m.role.length + contentLen + 12;
    }, 0) + JSON.stringify(allTools).length;
  const estimatedInputTokens = Math.max(1, Math.ceil(inputChars / 4));

  // 4b. Tier-based payload, image, input-token, and Upstash Redis rate-limit enforcement
  const isPaid = isByok || Boolean(passMeta.is_paid);
  const maxBodyBytes = isPaid ? MAX_PAID_BODY_BYTES : MAX_FREE_BODY_BYTES;
  const maxImages = isPaid ? 12 : 6;
  // Base64 overhead is ~4/3 of raw bytes.
  const maxSingleImageChars = isPaid ? 5_600_000 : 2_800_000;
  const maxInputTokens = isByok ? 0 : (isPaid ? paidMaxInputTokens : freeMaxInputTokens);
  const maxOutputTokens = isPaid ? paidMaxOutputTokens : freeMaxOutputTokens;

  if (bodyBytes > maxBodyBytes) {
    await refundIfNewlyPurchased();
    return jsonResponse(
      {
        error: "payload_too_large",
        message: `Request body exceeds your plan limit (${Math.round(maxBodyBytes / (1024 * 1024))} MB). Run /compact or remove large attachments.`,
      },
      413,
    );
  }
  if (normalized.imageCount > maxImages || normalized.maxSingleImageChars > maxSingleImageChars) {
    await refundIfNewlyPurchased();
    return jsonResponse(
      {
        error: "payload_too_large",
        message: `Too many or oversized images (max ${maxImages} images, ${isPaid ? "4 MB" : "2 MB"} each on your plan).`,
      },
      413,
    );
  }
  if (maxInputTokens > 0 && estimatedInputTokens > maxInputTokens) {
    await refundIfNewlyPurchased();
    return jsonResponse(
      {
        error: "input_too_large",
        message: `Prompt is too large (~${estimatedInputTokens.toLocaleString("en-US")} tokens; limit is ${maxInputTokens.toLocaleString("en-US")}). Run /compact to trim history.`,
      },
      413,
    );
  }

  const streamId = crypto.randomUUID();
  const effectiveRpm = isByok ? Math.max(paidRpm, 60) : (isPaid ? paidRpm : freeRpm);
  const effectiveBurst10s = isByok ? Math.max(paidBurst10s, 15) : (isPaid ? paidBurst10s : freeBurst10s);
  const effectiveConcurrency = isByok ? Math.max(paidMaxConcurrency, 4) : (isPaid ? paidMaxConcurrency : freeMaxConcurrency);
  const remainingQuotaUnits = isByok || isFreeUnlimited
    ? 0
    : Math.max(0, Number(passMeta.pass_quota_remaining ?? 0)) + Math.max(0, Number(passMeta.quota_wallet ?? 0));
  const weightedEstimatedInput = isByok
    ? 0
    : isFreeUnlimited
      ? estimatedInputTokens
      : Math.max(1, Math.ceil(estimatedInputTokens * Math.max(1, chargeMultiplier)));

  const rl = await checkAndAcquireChatLimits({
    userId,
    clientIp,
    streamId,
    rpmLimit: effectiveRpm,
    burst10sLimit: effectiveBurst10s,
    tpmLimit: isByok ? 0 : (isPaid ? paidTpm : freeTpm),
    maxConcurrency: effectiveConcurrency,
    ipRpmLimit: ipChatRpm,
    globalRpmLimit: globalChatRpm,
    globalDailyTokenLimit: isByok ? 0 : globalDailyTokenLimit,
    estimatedInputTokens: weightedEstimatedInput,
    dailyTokensUsed: 0,
    dailyTokenLimit: remainingQuotaUnits,
  });

  if (!rl.allowed) {
    await refundIfNewlyPurchased();
    const rateHeaders: Record<string, string> = {
      "Retry-After": String(Math.max(1, rl.retryAfterSecs)),
      "X-RateLimit-Limit-RPM": String(effectiveRpm),
      "X-RateLimit-Remaining-RPM": String(rl.remaining),
      "X-RateLimit-Reset": String(rl.resetSecs),
    };
    const reasonMessages: Record<string, string> = {
      account_cooldown: `Temporarily paused due to repeated rate-limit violations. Try again in ${rl.retryAfterSecs}s.`,
      concurrency_limit: `Too many concurrent requests active (max ${effectiveConcurrency}). Retrying in ${rl.retryAfterSecs}s.`,
      daily_token_limit_exceeded: `Not enough remaining quota for concurrent in-flight requests. Wait for active turns to finish or top up at ${upgradeLink}`,
      rate_limited_burst: `Sending requests too quickly. Please wait ${rl.retryAfterSecs}s.`,
      rate_limited_rpm: `Rate limit reached (${effectiveRpm} requests/min). Retrying in ${rl.retryAfterSecs}s.`,
      rate_limited_tpm: `Token throughput limit reached (${(isPaid ? paidTpm : freeTpm).toLocaleString("en-US")} tokens/min). Please wait ${rl.retryAfterSecs}s.`,
      rate_limited_ip: `Too many requests from this network. Please wait ${rl.retryAfterSecs}s.`,
      global_rate_limited: `Service is experiencing high traffic. Please retry in ${rl.retryAfterSecs}s.`,
      global_daily_limit: `Service daily capacity reached. Please try again later.`,
    };
    return jsonResponse(
      {
        error: rl.reason,
        message: reasonMessages[rl.reason] ?? `Rate limited. Please retry in ${rl.retryAfterSecs}s.`,
        retry_after: rl.retryAfterSecs,
        upgrade_url: upgradeLink,
      },
      429,
      rateHeaders,
    );
  }

  let slotReleased = false;
  const releaseSlot = async (actualTokens: number) => {
    if (slotReleased) return;
    slotReleased = true;
    await releaseChatSlotAndRecordTokens(userId, rl.leaseMember, actualTokens);
  };

  // 4b. Per-provider / per-model priority queue (Ultra > Paid > Free with reserved Free slots).
  //     BYOK bypasses the queue since it uses the user's own upstream API key.
  const shouldQueue = !isByok && queueEnabled && upstreamCandidates.length > 0;
  const queueTier: QueueTier = Boolean(passMeta.is_ultra)
    ? "ultra"
    : isPaid
      ? "paid"
      : "free";
  const rawTicketHdr = (req.headers.get("x-openmi-queue-ticket") ?? "").trim();
  const queueTicketId = /^[a-zA-Z0-9_-]{8,80}$/.test(rawTicketHdr)
    ? rawTicketHdr
    : crypto.randomUUID();
  const redisQueueMember = `${userId}:${queueTicketId}`;
  const primaryPoolId = upstreamCandidates.length > 0
    ? normalizeProviderPoolId(upstreamCandidates[0].baseUrl, upstreamModel, queueProviderOverrides)
    : "default";
  const primaryPoolCap = resolvePoolConfiguredCap(
    primaryPoolId,
    upstreamModel,
    queueDefaultProviderConcurrency,
    queueProviderOverrides,
  );

  let queueSlotReleased = false;
  let keepTicketOnHandoff = false;
  let queueAcquiredAtMs = 0;
  let streamSucceeded = false;

  const releaseQueueSlot = async (succeeded: boolean) => {
    if (!shouldQueue || queueSlotReleased || keepTicketOnHandoff) return;
    queueSlotReleased = true;
    const durationMs = queueAcquiredAtMs > 0 ? Math.max(0, Date.now() - queueAcquiredAtMs) : 0;
    await releaseProviderQueueSlot(
      primaryPoolId,
      redisQueueMember,
      durationMs,
      succeeded,
      primaryPoolCap,
    );
  };

  const initialQueueStep = shouldQueue
    ? await stepProviderQueue({
      poolId: primaryPoolId,
      ticketId: redisQueueMember,
      tier: queueTier,
      configuredCap: primaryPoolCap,
      freeReservedPct: queueFreeReservedPct,
      maxDepth: queueMaxDepth,
    })
    : null;

  if (initialQueueStep && initialQueueStep.status === "queue_full") {
    await Promise.all([refundIfNewlyPurchased(), releaseSlot(0)]);
    return jsonResponse(
      {
        error: "queue_full",
        message: `High demand on ${primaryPoolId} (queue full). Please retry in a few seconds.`,
        retry_after: 5,
        pool: primaryPoolId,
        upgrade_url: upgradeLink,
      },
      429,
      { "Retry-After": "5" },
    );
  }

  if (initialQueueStep && initialQueueStep.acquired) {
    queueAcquiredAtMs = Date.now();
  }

  // 5. Call upstream OpenAI-compatible chat completions API with streaming + usage reporting
  //    If fallbacks are configured, silently reroute on any upstream error before streaming starts.
  const attemptTimeoutMs = upstreamCandidates.length > 1
    ? FALLBACK_ATTEMPT_TIMEOUT_MS
    : UPSTREAM_TIMEOUT_MS;

  const markFreeApiCooldown = async (candidate: UpstreamCandidate, errSummary: string) => {
    if (!isFreeApiAuto || !candidate.providerId) return;
    const untilIso = new Date(Date.now() + FREE_API_COOLDOWN_MS).toISOString();
    await admin
      .from("user_providers")
      .update({
        cooldown_until: untilIso,
        last_error: errSummary.slice(0, 240),
        updated_at: new Date().toISOString(),
      })
      .eq("id", candidate.providerId)
      .eq("user_id", userId)
      .then(() => {}, () => {});
  };

  const clearFreeApiCooldown = async (candidate: UpstreamCandidate) => {
    if (!isFreeApiAuto || !candidate.providerId || !candidate.hadStaleCooldown) return;
    await admin
      .from("user_providers")
      .update({
        cooldown_until: null,
        last_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", candidate.providerId)
      .eq("user_id", userId)
      .then(() => {}, () => {});
  };

  const fetchCandidate = async (
    candidate: UpstreamCandidate,
    includeStreamOptions: boolean,
    includeReasoningEffort: boolean,
    candidateMessages: Array<Record<string, unknown>>,
  ): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`Upstream timed out after ${attemptTimeoutMs}ms`)),
      attemptTimeoutMs,
    );
    try {
      const resp = await fetch(`${candidate.baseUrl}/chat/completions`, {
        method: "POST",
        redirect: isByok ? "manual" : "follow",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${candidate.apiKey}`,
          Accept: "text/event-stream",
        },
        body: JSON.stringify({
          model: candidate.model,
          stream: true,
          ...(isByok ? {} : { max_tokens: maxOutputTokens }),
          ...(includeStreamOptions && !isByok ? { stream_options: { include_usage: true } } : {}),
          ...(includeReasoningEffort && reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          messages: candidateMessages,
          tools: allTools,
          tool_choice: "auto",
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      return resp;
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  };

  let upstreamResp: Response | null = null;
  let lastErrorStatus = 502;
  let lastErrorText = "";
  let lastNetworkError = "";
  let winningCandidate: UpstreamCandidate | null = null;
  let winningTrimmed = false;
  let winningDroppedCount = 0;
  const failedFreeProviders: Array<{ name: string; reason: string }> = [];

  const acquireUpstreamResponse = async (): Promise<Response | null> => {
    for (let cIdx = 0; cIdx < upstreamCandidates.length; cIdx++) {
      if (req.signal.aborted) return null;
      const candidate = upstreamCandidates[cIdx];
      const trimResult = isFreeApiAuto && candidate.contextWindow
        ? trimMessagesForContextWindow(
          upstreamMessages as Array<Record<string, unknown>>,
          candidate.contextWindow,
        )
        : { messages: upstreamMessages as Array<Record<string, unknown>>, trimmed: false, droppedCount: 0 };

      let resp: Response;
      try {
        let useStreamOptions = true;
        let useReasoningEffort = Boolean(reasoningEffort);
        resp = await fetchCandidate(candidate, useStreamOptions, useReasoningEffort, trimResult.messages);
        if (resp.status === 400) {
          const probeText = await resp.clone().text().catch(() => "");
          let shouldRetry = false;
          if (!isByok && useStreamOptions && /stream_options/i.test(probeText)) {
            useStreamOptions = false;
            shouldRetry = true;
          }
          if (useReasoningEffort && /reasoning_effort|reasoning/i.test(probeText)) {
            useReasoningEffort = false;
            shouldRetry = true;
          }
          if (shouldRetry) {
            resp = await fetchCandidate(candidate, useStreamOptions, useReasoningEffort, trimResult.messages);
          }
        }
      } catch (err) {
        lastNetworkError = err instanceof Error ? err.message : String(err);
        lastErrorStatus = 502;
        lastErrorText = "";
        if (isFreeApiAuto) {
          const pName = candidate.providerName ?? candidate.label;
          failedFreeProviders.push({ name: pName, reason: "timeout" });
          await markFreeApiCooldown(candidate, `Timeout/network error: ${lastNetworkError}`);
        }
        if (cIdx + 1 < upstreamCandidates.length) {
          console.warn(
            `[chat] ${candidate.label} (${candidate.model}) network/timeout error: ${lastNetworkError} — rerouting to ${upstreamCandidates[cIdx + 1].label} (${upstreamCandidates[cIdx + 1].model})`,
          );
          continue;
        }
        break;
      }

      if (resp.ok && resp.body) {
        if (cIdx > 0) {
          console.info(
            `[chat] Rerouted '${requestedModel}' successfully to ${candidate.label} (${candidate.model})`,
          );
        }
        upstreamResp = resp;
        winningCandidate = candidate;
        winningTrimmed = trimResult.trimmed;
        winningDroppedCount = trimResult.droppedCount;
        if (isFreeApiAuto) {
          byokProviderName = candidate.providerName ?? byokProviderName;
          void clearFreeApiCooldown(candidate);
        }
        return resp;
      }

      lastErrorStatus = resp.status;
      lastErrorText = (await resp.text().catch(() => "")) || resp.statusText;
      lastNetworkError = "";
      if (!isByok && resp.status === 429) {
        const candPoolId = normalizeProviderPoolId(candidate.baseUrl, candidate.model, queueProviderOverrides);
        const candCap = resolvePoolConfiguredCap(
          candPoolId,
          candidate.model,
          queueDefaultProviderConcurrency,
          queueProviderOverrides,
        );
        void recordProviderUpstream429(candPoolId, candCap);
      }
      if (isFreeApiAuto) {
        const pName = candidate.providerName ?? candidate.label;
        const reason = resp.status === 429 ? "rate_limited" : `HTTP ${resp.status}`;
        failedFreeProviders.push({ name: pName, reason });
        await markFreeApiCooldown(candidate, `${reason}: ${lastErrorText.slice(0, 160)}`);
      }
      if (cIdx + 1 < upstreamCandidates.length) {
        console.warn(
          `[chat] ${candidate.label} (${candidate.model}) returned HTTP ${resp.status} — rerouting to ${upstreamCandidates[cIdx + 1].label} (${upstreamCandidates[cIdx + 1].model})`,
        );
        continue;
      }
    }
    return null;
  };

  const needsQueueWait = Boolean(initialQueueStep && initialQueueStep.status === "queued");

  if (!needsQueueWait) {
    upstreamResp = await acquireUpstreamResponse();
    if (!upstreamResp || !upstreamResp.ok || !upstreamResp.body) {
      await Promise.all([refundIfNewlyPurchased(), releaseSlot(0), releaseQueueSlot(false)]);
      if (isFreeApiAuto) {
        const tried = failedFreeProviders.map((f) => `${f.name} (${f.reason})`).join(", ");
        return jsonResponse(
          {
            error: "free_api_all_failed",
            status: lastErrorStatus,
            message: tried
              ? `All Free API providers failed and were placed on a 1-minute timeout: ${tried}.`
              : `Free API failed (HTTP ${lastErrorStatus}): ${lastErrorText.slice(0, 300)}`,
          },
          502,
        );
      }
      if (lastNetworkError && !lastErrorText) {
        return jsonResponse(
          { error: "upstream_unreachable", message: lastNetworkError },
          502,
        );
      }
      if (isByok) {
        const snippet = lastErrorText.slice(0, 400);
        return jsonResponse(
          {
            error: "byok_upstream_error",
            status: lastErrorStatus,
            message: `BYOK provider '${byokProviderName}' returned HTTP ${lastErrorStatus}: ${snippet}`,
          },
          502,
        );
      }
      // Never forward upstream provider 401/402/403 directly as the Edge Function's HTTP status,
      // because clients treat 401/403 as an expired Openmi login and 402 as exhausted Openmi credits.
      const clientStatus =
        lastErrorStatus >= 400 &&
        lastErrorStatus < 500 &&
        lastErrorStatus !== 401 &&
        lastErrorStatus !== 402 &&
        lastErrorStatus !== 403
          ? lastErrorStatus
          : 502;
      return jsonResponse(
        {
          error: "upstream_error",
          status: lastErrorStatus,
          message: lastErrorText.slice(0, 500),
        },
        clientStatus,
      );
    }
  }

  // 6. Translate upstream OpenAI SSE stream into Openmi SSE chunks and record input+output tokens
  let upstreamReader: ReadableStreamDefaultReader<Uint8Array> | null = upstreamResp?.body
    ? upstreamResp.body.getReader()
    : null;
  const decoder = new TextDecoder();

  let reportedTokens = 0;
  let outputChars = 0;
  let commitPromise: Promise<void> | null = null;
  let upstreamStarted = !needsQueueWait;

  const commitTokenUsage = (): Promise<void> => {
    if (commitPromise) return commitPromise;
    commitPromise = (async () => {
      if (!upstreamStarted) {
        await Promise.allSettled([
          refundIfNewlyPurchased(),
          releaseSlot(0),
          releaseQueueSlot(false),
        ]);
        return;
      }
      if (isByok) {
        await Promise.allSettled([releaseSlot(0), releaseQueueSlot(streamSucceeded)]);
        return;
      }
      // Fall back to an input+output estimate so a cancelled or usage-less stream
      // (e.g. Ctrl+C mid-generation, upstream abort) still counts partial output.
      const tokensToRecord =
        reportedTokens > 0
          ? reportedTokens
          : Math.max(1, Math.ceil((inputChars + outputChars) / 4));
      if (isFreeUnlimited) {
        await Promise.allSettled([
          admin.rpc("record_free_model_tokens", {
            p_user_id: userId,
            p_model_id: chargeModelId,
            p_tokens: tokensToRecord,
          }),
          releaseSlot(tokensToRecord),
          releaseQueueSlot(streamSucceeded),
        ]);
        return;
      }
      await Promise.allSettled([
        admin.rpc("record_token_usage", {
          p_user_id: userId,
          p_tokens: tokensToRecord,
          p_multiplier: chargeMultiplier,
          p_allow_wallet: true,
          p_model_id: chargeModelId,
          p_paid_only: chargePaidOnly,
        }),
        releaseSlot(tokensToRecord),
        releaseQueueSlot(streamSucceeded),
      ]);
    })();
    return commitPromise;
  };

  const sleepAbortable = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (req.signal.aborted) {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        req.signal.removeEventListener("abort", onAbort);
        resolve(true);
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      req.signal.addEventListener("abort", onAbort, { once: true });
    });

  // A client disconnect (Ctrl+C) aborts the request; stop reading upstream and
  // settle the partial turn here too, in case the runtime does not drive cancel().
  req.signal.addEventListener("abort", () => {
    upstreamReader?.cancel().catch(() => {});
    void commitTokenUsage();
  });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let buffer = "";
      let finishReason = "stop";
      const pendingCalls = new Map<number, PendingToolCall>();
      let lastEmitMs = Date.now();
      const encoder = new TextEncoder();
      const maybeKeepalive = () => {
        const now = Date.now();
        if (now - lastEmitMs >= 5000) {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
          lastEmitMs = now;
        }
      };

      const flushToolCalls = () => {
        const sorted = [...pendingCalls.entries()].sort((a, b) => a[0] - b[0]);
        for (const [idx, tc] of sorted) {
          if (!tc.name) continue;
          let parsedArgs: unknown = {};
          try {
            parsedArgs = tc.arguments.trim() ? JSON.parse(tc.arguments) : {};
          } catch (_) {
            parsedArgs = { raw: tc.arguments };
          }
          controller.enqueue(
            sseLine({
              type: "tool_call",
              call_id: tc.id || `call_${idx}`,
              tool_name: tc.name,
              arguments: parsedArgs,
            }),
          );
          lastEmitMs = Date.now();
        }
        pendingCalls.clear();
      };

      try {
        if (needsQueueWait && initialQueueStep) {
          let currentStep = initialQueueStep;
          const waitStartedMs = Date.now();
          const effectiveHoldMs = (currentStep.position > 80 ? Math.min(queueSseWaitSecs, 6) : queueSseWaitSecs) * 1000;

          while (!currentStep.acquired) {
            if (req.signal.aborted) {
              return;
            }
            controller.enqueue(
              sseLine({
                type: "queue",
                status: "waiting",
                position: currentStep.position,
                estimated_wait_sec: currentStep.estimatedWaitSecs,
                tier: queueTier,
                pool: primaryPoolId,
                ticket_id: queueTicketId,
                active: currentStep.activeCount,
                capacity: currentStep.effectiveCap,
              }),
            );
            lastEmitMs = Date.now();

            if (Date.now() - waitStartedMs >= effectiveHoldMs) {
              keepTicketOnHandoff = true;
              controller.enqueue(
                sseLine({
                  type: "queue_handoff",
                  ticket_id: queueTicketId,
                  position: currentStep.position,
                  estimated_wait_sec: currentStep.estimatedWaitSecs,
                  tier: queueTier,
                  pool: primaryPoolId,
                  retry_after: 2,
                }),
              );
              return;
            }

            const okSleep = await sleepAbortable(1000);
            if (!okSleep || req.signal.aborted) {
              return;
            }

            currentStep = await stepProviderQueue({
              poolId: primaryPoolId,
              ticketId: redisQueueMember,
              tier: queueTier,
              configuredCap: primaryPoolCap,
              freeReservedPct: queueFreeReservedPct,
              maxDepth: queueMaxDepth,
            });
            if (currentStep.status === "queue_full") {
              controller.enqueue(
                sseLine({
                  type: "error",
                  code: "queue_full",
                  message: `High demand on ${primaryPoolId} (queue full). Please retry in a few seconds.`,
                }),
              );
              return;
            }
          }

          queueAcquiredAtMs = Date.now();
          controller.enqueue(
            sseLine({
              type: "queue",
              status: "admitted",
              position: 0,
              estimated_wait_sec: 0,
              tier: queueTier,
              pool: primaryPoolId,
              ticket_id: queueTicketId,
            }),
          );
          lastEmitMs = Date.now();

          upstreamResp = await acquireUpstreamResponse();
          if (!upstreamResp || !upstreamResp.ok || !upstreamResp.body) {
            controller.enqueue(
              sseLine({
                type: "error",
                code: "upstream_error",
                message: lastErrorText
                  ? lastErrorText.slice(0, 500)
                  : lastNetworkError || `Upstream provider returned HTTP ${lastErrorStatus}.`,
              }),
            );
            return;
          }
          upstreamReader = upstreamResp.body.getReader();
          upstreamStarted = true;
        }

        if (!upstreamReader) {
          return;
        }

        if (isFreeApiAuto && winningCandidate) {
          const switched = failedFreeProviders.length > 0 || Boolean(skippedPrimaryName);
          if (switched) {
            const fromName = failedFreeProviders[0]?.name || skippedPrimaryName;
            const reason = failedFreeProviders[0]?.reason || skippedPrimaryReason || "cooldown";
            const toName = winningCandidate.providerName ?? winningCandidate.label;
            const trimNote = winningTrimmed ? ` · trimmed ${winningDroppedCount} older msg(s)` : "";
            const reasonLabel = reason === "rate_limited"
              ? "hit rate limit (1m timeout)"
              : reason === "timeout"
                ? "timed out (1m timeout)"
                : reason.startsWith("on ")
                  ? reason
                  : `${reason} (1m timeout)`;
            controller.enqueue(
              sseLine({
                type: "failover",
                from_provider: fromName,
                to_provider: toName,
                to_model: winningCandidate.model,
                reason,
                trimmed: winningTrimmed,
                dropped_messages: winningDroppedCount,
                message: `Switched to ${toName} (${winningCandidate.model}) — ${fromName} ${reasonLabel}${trimNote}`,
              }),
            );
            lastEmitMs = Date.now();
          }
        }
        while (true) {
          const { done, value } = await upstreamReader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.length > 0 && !buffer.endsWith("\n")) {
              buffer += "\n";
            }
          } else {
            buffer += decoder.decode(value, { stream: true });
          }

          let nl: number;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl).replace(/\r$/, "");
            buffer = buffer.slice(nl + 1);
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") continue;

            let parsed: Record<string, unknown>;
            try {
              const raw = JSON.parse(data);
              if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
              parsed = raw as Record<string, unknown>;
            } catch (_) {
              continue;
            }

            // Capture OpenAI-compatible usage chunk (prompt_tokens + completion_tokens),
            // discounting cached prompt tokens (weighted at 10% to match upstream cache pricing).
            if (parsed.usage && typeof parsed.usage === "object") {
              const u = parsed.usage as Record<string, unknown>;
              const promptTok =
                typeof u.prompt_tokens === "number" && Number.isFinite(u.prompt_tokens)
                  ? Math.max(0, Math.floor(u.prompt_tokens))
                  : typeof u.input_tokens === "number" && Number.isFinite(u.input_tokens)
                    ? Math.max(0, Math.floor(u.input_tokens))
                    : 0;
              const completionTok =
                typeof u.completion_tokens === "number" && Number.isFinite(u.completion_tokens)
                  ? Math.max(0, Math.floor(u.completion_tokens))
                  : typeof u.output_tokens === "number" && Number.isFinite(u.output_tokens)
                    ? Math.max(0, Math.floor(u.output_tokens))
                    : 0;
              const totalTok =
                typeof u.total_tokens === "number" && Number.isFinite(u.total_tokens)
                  ? Math.max(0, Math.floor(u.total_tokens))
                  : 0;
              const promptDetails =
                u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
                  ? (u.prompt_tokens_details as Record<string, unknown>)
                  : u.input_tokens_details && typeof u.input_tokens_details === "object"
                    ? (u.input_tokens_details as Record<string, unknown>)
                    : null;
              const cachedTokRaw =
                promptDetails &&
                typeof promptDetails.cached_tokens === "number" &&
                Number.isFinite(promptDetails.cached_tokens)
                  ? Math.max(0, Math.floor(promptDetails.cached_tokens))
                  : typeof u.cache_read_input_tokens === "number" &&
                      Number.isFinite(u.cache_read_input_tokens)
                    ? Math.max(0, Math.floor(u.cache_read_input_tokens))
                    : 0;
              const cachedTok = Math.min(promptTok, cachedTokRaw);
              const effectivePromptTok = (promptTok - cachedTok) + Math.ceil(cachedTok * 0.1);
              const combined = effectivePromptTok + completionTok;
              if (combined > 0 || totalTok > 0) {
                reportedTokens = combined > 0 ? combined : totalTok;
              }
            }

            if (parsed.error && typeof parsed.error === "object") {
              const e = parsed.error as Record<string, unknown>;
              controller.enqueue(
                sseLine({
                  type: "error",
                  code: String(e.code ?? "upstream_error"),
                  message: String(e.message ?? "Upstream stream error"),
                }),
              );
              await commitTokenUsage();
              controller.close();
              return;
            }

            const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
            const choice = choices?.[0];
            if (!choice) continue;

            const delta = choice.delta as Record<string, unknown> | undefined;
            if (delta) {
              const reasoningChunk =
                typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0
                  ? delta.reasoning_content
                  : typeof delta.reasoning === "string" && delta.reasoning.length > 0
                    ? delta.reasoning
                    : "";
              if (reasoningChunk) {
                outputChars += reasoningChunk.length;
                controller.enqueue(sseLine({ type: "thinking_delta", text: reasoningChunk }));
                lastEmitMs = Date.now();
              }
              if (typeof delta.content === "string" && delta.content.length > 0) {
                outputChars += delta.content.length;
                controller.enqueue(sseLine({ type: "text_delta", text: delta.content }));
                lastEmitMs = Date.now();
              }
              const tcDeltas = delta.tool_calls as Array<Record<string, unknown>> | undefined;
              if (Array.isArray(tcDeltas)) {
                for (const tcd of tcDeltas) {
                  const idx = typeof tcd.index === "number" ? tcd.index : 0;
                  const entry = pendingCalls.get(idx) ?? { id: "", name: "", arguments: "" };
                  if (typeof tcd.id === "string" && tcd.id) entry.id = tcd.id;
                  const fn = tcd.function as Record<string, unknown> | undefined;
                  if (fn) {
                    if (typeof fn.name === "string" && fn.name) {
                      outputChars += fn.name.length;
                      entry.name += fn.name;
                    }
                    if (typeof fn.arguments === "string" && fn.arguments) {
                      outputChars += fn.arguments.length;
                      entry.arguments += fn.arguments;
                    }
                  }
                  pendingCalls.set(idx, entry);
                }
                maybeKeepalive();
              }
            }

            if (typeof choice.finish_reason === "string" && choice.finish_reason) {
              finishReason = choice.finish_reason;
            }
          }
          if (done) break;
        }

        flushToolCalls();
        streamSucceeded = true;
        await commitTokenUsage();
        controller.enqueue(sseLine({ type: "done", finish_reason: finishReason }));
      } catch (err) {
        await commitTokenUsage();
        controller.enqueue(
          sseLine({
            type: "error",
            code: "stream_error",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        await commitTokenUsage();
        try {
          controller.close();
        } catch {
          // Already closed (e.g. early return on upstream error or cancelled stream).
        }
      }
    },
    cancel() {
      // Returning the promise keeps the isolate alive until the charge is written.
      upstreamReader?.cancel().catch(() => {});
      return commitTokenUsage();
    },
  });

  const extraHeaders: Record<string, string> = {};
  if (typeof passMeta.plan === "string") extraHeaders["X-Openmi-Plan"] = passMeta.plan;
  if (typeof passMeta.daily_quota_used === "number") {
    extraHeaders["X-Openmi-Daily-Quota-Used"] = String(passMeta.daily_quota_used);
  }
  if (typeof passMeta.daily_quota_limit === "number") {
    extraHeaders["X-Openmi-Daily-Quota-Limit"] = String(passMeta.daily_quota_limit);
  }
  if (typeof passMeta.quota_wallet === "number") {
    extraHeaders["X-Openmi-Quota-Wallet"] = String(passMeta.quota_wallet);
  }
  if (typeof passMeta.wallet_credit === "number") {
    extraHeaders["X-Openmi-Wallet-Credit"] = String(passMeta.wallet_credit);
  }
  if (typeof passMeta.daily_tokens_used === "number") {
    extraHeaders["X-Openmi-Daily-Tokens-Used"] = String(passMeta.daily_tokens_used);
  }
  extraHeaders["X-RateLimit-Limit-RPM"] = String(isPaid ? paidRpm : freeRpm);
  extraHeaders["X-RateLimit-Remaining-RPM"] = String(rl.remaining);
  extraHeaders["X-RateLimit-Reset"] = String(rl.resetSecs);
  if (shouldQueue) {
    extraHeaders["X-Openmi-Queue-Ticket"] = queueTicketId;
  }
  if (isFreeApiAuto && winningCandidate) {
    extraHeaders["X-Openmi-Free-Api-Provider"] = winningCandidate.providerName ?? winningCandidate.label;
    extraHeaders["X-Openmi-Free-Api-Model"] = winningCandidate.model;
    if (failedFreeProviders.length > 0 || skippedPrimaryName) {
      extraHeaders["X-Openmi-Free-Api-Failover"] = "1";
    }
  }

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
});
