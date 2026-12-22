// Shared Upstash Redis REST client & atomic Lua rate limiters for Supabase Edge Functions.
// Requires Supabase Secrets:
//   UPSTASH_REDIS_REST_URL
//   UPSTASH_REDIS_REST_TOKEN
//
// Design:
// - Zero external dependencies (plain `fetch` to Upstash REST API with a 2.5s timeout).
// - Fails open on network/config errors so an Upstash outage never breaks legitimate users
//   (Postgres daily token caps and payload limits still apply).
// - Uses atomic Lua scripts (EVAL) so every chat request needs at most 1 Redis round-trip
//   on entry and 1 on stream completion.

const REDIS_TIMEOUT_MS = 2500;
const CONCURRENCY_LEASE_MS = 300_000; // 5 minutes max lease (supports slow providers; released immediately on completion)
const ABUSE_STRIKE_WINDOW_SEC = 300; // 5 minutes
const ABUSE_STRIKE_THRESHOLD = 30; // 30 rate-limit hits in 5 min -> 5-minute cooldown
const ABUSE_COOLDOWN_SEC = 300;

function getUpstashConfig(): { url: string; token: string } | null {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") ?? "").trim().replace(/\/+$/, "");
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") ?? "").trim();
  if (!url || !token) return null;
  return { url, token };
}

export function isUpstashConfigured(): boolean {
  return getUpstashConfig() !== null;
}

export function getClientIp(req: Request): string {
  // Prefer platform-set x-real-ip on Supabase Edge; never trust client-spoofable
  // cf-connecting-ip or the left-most (client-supplied) x-forwarded-for entry.
  const real = req.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return "unknown";
}

async function redisCommand<T = unknown>(command: (string | number)[]): Promise<T | null> {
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
    if (!resp.ok) {
      console.warn(`[upstash] HTTP ${resp.status} for ${command[0]}`);
      return null;
    }
    const json = (await resp.json()) as { result?: T; error?: string };
    if (json.error) {
      console.warn(`[upstash] Redis error: ${json.error}`);
      return null;
    }
    return (json.result ?? null) as T | null;
  } catch (err) {
    console.warn(`[upstash] Request failed (failing open): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

// Atomic Lua script: checks cooldown, concurrency, anti-TOCTOU in-flight token reservation,
// 10s burst, 60s RPM, 60s TPM, per-IP RPM, global RPM, and global daily token cap in 1 round-trip.
const CHAT_ACQUIRE_LUA = `
local cooldownKey   = KEYS[1]
local strikesKey    = KEYS[2]
local concKey       = KEYS[3]
local b10CurrKey    = KEYS[4]
local b10PrevKey    = KEYS[5]
local rpmCurrKey    = KEYS[6]
local rpmPrevKey    = KEYS[7]
local tpmCurrKey    = KEYS[8]
local tpmPrevKey    = KEYS[9]
local ipCurrKey     = KEYS[10]
local ipPrevKey     = KEYS[11]
local globCurrKey   = KEYS[12]
local globPrevKey   = KEYS[13]
local globDayTokKey = KEYS[14]

local nowMs         = tonumber(ARGV[1])
local elapsed10     = tonumber(ARGV[2])
local elapsed60     = tonumber(ARGV[3])
local rpmLimit      = tonumber(ARGV[4])
local burst10Limit  = tonumber(ARGV[5])
local tpmLimit      = tonumber(ARGV[6])
local maxConc       = tonumber(ARGV[7])
local ipRpmLimit    = tonumber(ARGV[8])
local globRpmLimit  = tonumber(ARGV[9])
local globDayLimit  = tonumber(ARGV[10])
local estInputTok   = tonumber(ARGV[11])
local dailyTokUsed  = tonumber(ARGV[12])
local dailyTokLimit = tonumber(ARGV[13])
local leaseMember   = ARGV[14]
local leaseMs       = tonumber(ARGV[15])
local strikeWinSec  = tonumber(ARGV[16])
local strikeThresh  = tonumber(ARGV[17])
local cooldownSec   = tonumber(ARGV[18])
local hasIp         = tonumber(ARGV[19])

local function sliding(currKey, prevKey, winSec, elapsed)
  local curr = tonumber(redis.call("GET", currKey) or "0")
  local prev = tonumber(redis.call("GET", prevKey) or "0")
  local weight = (winSec - elapsed) / winSec
  if weight < 0 then weight = 0 end
  return curr + math.floor(prev * weight)
end

local function record_strike()
  local s = redis.call("INCR", strikesKey)
  if s == 1 then
    redis.call("EXPIRE", strikesKey, strikeWinSec)
  end
  if s >= strikeThresh then
    redis.call("SET", cooldownKey, "1", "EX", cooldownSec)
    redis.call("DEL", strikesKey)
    return cooldownSec
  end
  return 0
end

local reset60 = math.max(1, 60 - elapsed60)

-- 1. Abuse cooldown check
local cdTtl = redis.call("TTL", cooldownKey)
if cdTtl and cdTtl > 0 then
  return {0, "account_cooldown", cdTtl, rpmLimit, 0, cdTtl}
end

-- 2. Prune expired concurrency leases & check concurrency
redis.call("ZREMRANGEBYSCORE", concKey, "-inf", nowMs)
local activeCount = redis.call("ZCARD", concKey)
if maxConc > 0 and activeCount >= maxConc then
  return {0, "concurrency_limit", 3, maxConc, 0, 3}
end

-- 3. Anti-TOCTOU parallel daily token reservation check
if dailyTokLimit > 0 then
  local members = redis.call("ZRANGE", concKey, 0, -1)
  local inFlightTok = 0
  for i = 1, #members do
    local sep = string.find(members[i], ":")
    if sep then
      local tok = tonumber(string.sub(members[i], sep + 1)) or 0
      inFlightTok = inFlightTok + tok
    end
  end
  if (dailyTokUsed + inFlightTok + estInputTok) > dailyTokLimit then
    return {0, "daily_token_limit_exceeded", 60, dailyTokLimit, 0, 60}
  end
end

-- 4. Burst 10s check
if burst10Limit > 0 then
  local b10 = sliding(b10CurrKey, b10PrevKey, 10, elapsed10)
  if b10 >= burst10Limit then
    local cd = record_strike()
    if cd > 0 then
      return {0, "account_cooldown", cd, rpmLimit, 0, cd}
    end
    local retry = math.max(1, 10 - elapsed10)
    return {0, "rate_limited_burst", retry, burst10Limit, 0, retry}
  end
end

-- 5. User RPM 60s check
local userRpm = sliding(rpmCurrKey, rpmPrevKey, 60, elapsed60)
if rpmLimit > 0 and userRpm >= rpmLimit then
  local cd = record_strike()
  if cd > 0 then
    return {0, "account_cooldown", cd, rpmLimit, 0, cd}
  end
  local retry = math.max(2, math.min(15, reset60))
  return {0, "rate_limited_rpm", retry, rpmLimit, 0, reset60}
end

-- 6. User TPM 60s check
if tpmLimit > 0 then
  local userTpm = sliding(tpmCurrKey, tpmPrevKey, 60, elapsed60)
  if (userTpm + estInputTok) > tpmLimit then
    local cd = record_strike()
    if cd > 0 then
      return {0, "account_cooldown", cd, tpmLimit, 0, cd}
    end
    local retry = math.max(3, math.min(20, reset60))
    return {0, "rate_limited_tpm", retry, tpmLimit, 0, reset60}
  end
end

-- 7. Per-IP RPM 60s check
if hasIp == 1 and ipRpmLimit > 0 then
  local ipRpm = sliding(ipCurrKey, ipPrevKey, 60, elapsed60)
  if ipRpm >= ipRpmLimit then
    local retry = math.max(2, math.min(15, reset60))
    return {0, "rate_limited_ip", retry, ipRpmLimit, 0, reset60}
  end
end

-- 8. Global RPM circuit breaker
if globRpmLimit > 0 then
  local globRpm = sliding(globCurrKey, globPrevKey, 60, elapsed60)
  if globRpm >= globRpmLimit then
    return {0, "global_rate_limited", 5, globRpmLimit, 0, 5}
  end
end

-- 9. Global daily token circuit breaker
if globDayLimit > 0 then
  local globDay = tonumber(redis.call("GET", globDayTokKey) or "0")
  if globDay >= globDayLimit then
    return {0, "global_daily_limit", 60, globDayLimit, 0, 60}
  end
end

-- All checks passed: acquire concurrency lease & increment sliding counters
redis.call("ZADD", concKey, nowMs + leaseMs, leaseMember)
redis.call("EXPIRE", concKey, math.ceil(leaseMs / 1000) + 60)

if burst10Limit > 0 then
  local v = redis.call("INCR", b10CurrKey)
  if v == 1 then redis.call("EXPIRE", b10CurrKey, 25) end
end
if rpmLimit > 0 then
  local v = redis.call("INCR", rpmCurrKey)
  if v == 1 then redis.call("EXPIRE", rpmCurrKey, 130) end
end
if hasIp == 1 and ipRpmLimit > 0 then
  local v = redis.call("INCR", ipCurrKey)
  if v == 1 then redis.call("EXPIRE", ipCurrKey, 130) end
end
if globRpmLimit > 0 then
  local v = redis.call("INCR", globCurrKey)
  if v == 1 then redis.call("EXPIRE", globCurrKey, 130) end
end

local remaining = rpmLimit > 0 and math.max(0, rpmLimit - (userRpm + 1)) or 999999
return {1, "ok", 0, rpmLimit, remaining, reset60}
`;

const CHAT_RELEASE_LUA = `
local concKey       = KEYS[1]
local tpmCurrKey    = KEYS[2]
local globDayTokKey = KEYS[3]

local leaseMember   = ARGV[1]
local actualTokens  = tonumber(ARGV[2]) or 0

redis.call("ZREM", concKey, leaseMember)

if actualTokens > 0 then
  local t = redis.call("INCRBY", tpmCurrKey, actualTokens)
  if t == actualTokens then
    redis.call("EXPIRE", tpmCurrKey, 130)
  end
  local g = redis.call("INCRBY", globDayTokKey, actualTokens)
  if g == actualTokens then
    redis.call("EXPIRE", globDayTokKey, 90000)
  end
end
return 1
`;

const SIMPLE_RL_LUA = `
local currKey = KEYS[1]
local prevKey = KEYS[2]
local winSec  = tonumber(ARGV[1])
local elapsed = tonumber(ARGV[2])
local limit   = tonumber(ARGV[3])

local curr = tonumber(redis.call("GET", currKey) or "0")
local prev = tonumber(redis.call("GET", prevKey) or "0")
local weight = (winSec - elapsed) / winSec
if weight < 0 then weight = 0 end
local count = curr + math.floor(prev * weight)
local reset = math.max(1, winSec - elapsed)

if count >= limit then
  return {0, count, reset}
end

local v = redis.call("INCR", currKey)
if v == 1 then
  redis.call("EXPIRE", currKey, winSec * 2 + 10)
end
return {1, count + 1, reset}
`;

export interface ChatLimitParams {
  userId: string;
  clientIp: string;
  streamId: string;
  rpmLimit: number;
  burst10sLimit: number;
  tpmLimit: number;
  maxConcurrency: number;
  ipRpmLimit: number;
  globalRpmLimit: number;
  globalDailyTokenLimit: number;
  estimatedInputTokens: number;
  dailyTokensUsed: number;
  dailyTokenLimit: number;
}

export interface ChatLimitResult {
  allowed: boolean;
  reason: string;
  retryAfterSecs: number;
  limit: number;
  remaining: number;
  resetSecs: number;
  leaseMember: string;
}

export async function checkAndAcquireChatLimits(params: ChatLimitParams): Promise<ChatLimitResult> {
  const leaseMember = `${params.streamId}:${Math.max(0, Math.floor(params.estimatedInputTokens))}`;
  const defaultOk: ChatLimitResult = {
    allowed: true,
    reason: "ok",
    retryAfterSecs: 0,
    limit: params.rpmLimit,
    remaining: params.rpmLimit,
    resetSecs: 60,
    leaseMember,
  };

  if (!isUpstashConfigured()) return defaultOk;

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const b10Bucket = Math.floor(nowSec / 10);
  const elapsed10 = nowSec % 10;
  const minBucket = Math.floor(nowSec / 60);
  const elapsed60 = nowSec % 60;
  const utcDay = new Date(nowMs).toISOString().slice(0, 10);
  const safeIp = params.clientIp && params.clientIp !== "unknown" ? params.clientIp : "none";
  const hasIp = safeIp !== "none" ? 1 : 0;

  const keys = [
    `openmi:rl:cooldown:${params.userId}`,
    `openmi:rl:strikes:${params.userId}`,
    `openmi:rl:conc:${params.userId}`,
    `openmi:rl:b10:${params.userId}:${b10Bucket}`,
    `openmi:rl:b10:${params.userId}:${b10Bucket - 1}`,
    `openmi:rl:rpm:${params.userId}:${minBucket}`,
    `openmi:rl:rpm:${params.userId}:${minBucket - 1}`,
    `openmi:rl:tpm:${params.userId}:${minBucket}`,
    `openmi:rl:tpm:${params.userId}:${minBucket - 1}`,
    `openmi:rl:ip:${safeIp}:${minBucket}`,
    `openmi:rl:ip:${safeIp}:${minBucket - 1}`,
    `openmi:rl:global:rpm:${minBucket}`,
    `openmi:rl:global:rpm:${minBucket - 1}`,
    `openmi:rl:global:dtok:${utcDay}`,
  ];

  const args = [
    nowMs,
    elapsed10,
    elapsed60,
    Math.max(0, Math.floor(params.rpmLimit)),
    Math.max(0, Math.floor(params.burst10sLimit)),
    Math.max(0, Math.floor(params.tpmLimit)),
    Math.max(1, Math.floor(params.maxConcurrency)),
    Math.max(0, Math.floor(params.ipRpmLimit)),
    Math.max(0, Math.floor(params.globalRpmLimit)),
    Math.max(0, Math.floor(params.globalDailyTokenLimit)),
    Math.max(0, Math.floor(params.estimatedInputTokens)),
    Math.max(0, Math.floor(params.dailyTokensUsed)),
    Math.max(0, Math.floor(params.dailyTokenLimit)),
    leaseMember,
    CONCURRENCY_LEASE_MS,
    ABUSE_STRIKE_WINDOW_SEC,
    ABUSE_STRIKE_THRESHOLD,
    ABUSE_COOLDOWN_SEC,
    hasIp,
  ];

  const res = await redisCommand<[number, string, number, number, number, number]>([
    "EVAL",
    CHAT_ACQUIRE_LUA,
    keys.length,
    ...keys,
    ...args,
  ]);

  if (!Array.isArray(res) || res.length < 6) {
    return defaultOk;
  }

  return {
    allowed: Number(res[0]) === 1,
    reason: String(res[1] ?? "ok"),
    retryAfterSecs: Math.max(0, Number(res[2] ?? 0)),
    limit: Math.max(0, Number(res[3] ?? 0)),
    remaining: Math.max(0, Number(res[4] ?? 0)),
    resetSecs: Math.max(1, Number(res[5] ?? 60)),
    leaseMember,
  };
}

export async function releaseChatSlotAndRecordTokens(
  userId: string,
  leaseMember: string,
  actualTokens: number,
): Promise<void> {
  if (!isUpstashConfigured()) return;
  const nowMs = Date.now();
  const minBucket = Math.floor(nowMs / 60_000);
  const utcDay = new Date(nowMs).toISOString().slice(0, 10);

  const keys = [
    `openmi:rl:conc:${userId}`,
    `openmi:rl:tpm:${userId}:${minBucket}`,
    `openmi:rl:global:dtok:${utcDay}`,
  ];

  await redisCommand([
    "EVAL",
    CHAT_RELEASE_LUA,
    keys.length,
    ...keys,
    leaseMember,
    Math.max(0, Math.floor(actualTokens)),
  ]);
}

export async function checkSimpleRateLimit(
  scope: string,
  key: string,
  limit: number,
  windowSec = 60,
): Promise<{ allowed: boolean; remaining: number; resetSecs: number }> {
  if (!isUpstashConfigured() || limit <= 0) {
    return { allowed: true, remaining: limit, resetSecs: windowSec };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const bucket = Math.floor(nowSec / windowSec);
  const elapsed = nowSec % windowSec;
  const currKey = `openmi:rl:${scope}:${key}:${bucket}`;
  const prevKey = `openmi:rl:${scope}:${key}:${bucket - 1}`;

  const res = await redisCommand<[number, number, number]>([
    "EVAL",
    SIMPLE_RL_LUA,
    2,
    currKey,
    prevKey,
    windowSec,
    elapsed,
    Math.max(1, Math.floor(limit)),
  ]);

  if (!Array.isArray(res) || res.length < 3) {
    return { allowed: true, remaining: limit, resetSecs: windowSec };
  }

  const allowed = Number(res[0]) === 1;
  const count = Number(res[1] ?? 0);
  const resetSecs = Math.max(1, Number(res[2] ?? windowSec));
  return {
    allowed,
    remaining: Math.max(0, limit - count),
    resetSecs,
  };
}

// ============================================================================
// Per-Provider Priority Queue + Adaptive 429 Throttling (AIMD)
// ============================================================================

export type QueueTier = "ultra" | "paid" | "free";

const QUEUE_LEASE_MS = 300_000; // 5 min active slot lease (supports slow providers; released immediately on completion)
const QUEUE_HEARTBEAT_MS = 20_000; // 20s ticket heartbeat TTL (auto-evicts abandoned clients)

export function normalizeProviderPoolId(baseUrl: string, modelId?: string, overrides?: Record<string, number>): string {
  const cleanModel = (modelId ?? "").trim().toLowerCase();
  if (overrides && cleanModel && typeof overrides[cleanModel] === "number" && overrides[cleanModel] >= 1) {
    return `model:${cleanModel.replace(/[^a-z0-9._:/-]/g, "_")}`;
  }
  let host = "default";
  try {
    const parsed = new URL(baseUrl);
    host = parsed.hostname.toLowerCase();
  } catch {
    host = baseUrl.toLowerCase().replace(/^https?:\/\//, "").split("/")[0] || "default";
  }
  const safeHost = host.replace(/[^a-z0-9._-]/g, "_") || "default";
  if (overrides && typeof overrides[safeHost] === "number" && overrides[safeHost] >= 1) {
    return safeHost;
  }
  return safeHost;
}

export function resolvePoolConfiguredCap(
  poolId: string,
  modelId: string,
  defaultCap: number,
  overrides: Record<string, number>,
): number {
  const cleanModel = modelId.trim().toLowerCase();
  const modelKey = `model:${cleanModel.replace(/[^a-z0-9._:/-]/g, "_")}`;
  const candidates = [poolId, cleanModel, modelKey];
  for (const key of candidates) {
    const val = overrides[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 1) {
      return Math.min(1000, Math.floor(val));
    }
  }
  return Math.max(1, Math.min(1000, Math.floor(defaultCap)));
}

// Atomic Lua script:
// - Prunes expired active leases and stale waiting tickets (missed heartbeats).
// - Enforces strict priority (ultra > paid > free) with work-conserving reserved Free slots.
// - Applies AIMD adaptive cap if upstream recently returned 429.
// - Preserves original arrival timestamp when resuming an existing ticketId.
const QUEUE_STEP_LUA = `
local activePaidKey = KEYS[1]
local activeFreeKey = KEYS[2]
local waitUltraKey  = KEYS[3]
local waitPaidKey   = KEYS[4]
local waitFreeKey   = KEYS[5]
local hbKey         = KEYS[6]
local aimdKey       = KEYS[7]
local poolsKey      = KEYS[8]
local avgMsKey      = KEYS[9]

local nowMs           = tonumber(ARGV[1])
local ticketId        = ARGV[2]
local tier            = ARGV[3]
local configuredCap   = tonumber(ARGV[4])
local freeReservedPct = tonumber(ARGV[5])
local maxDepth        = tonumber(ARGV[6])
local leaseMs         = tonumber(ARGV[7])
local heartbeatMs     = tonumber(ARGV[8])
local poolId          = ARGV[9]

-- Track pool for admin diagnostics (prune pools idle > 15 min)
redis.call("ZADD", poolsKey, nowMs, poolId)
redis.call("ZREMRANGEBYSCORE", poolsKey, "-inf", nowMs - 900000)

-- 1. Prune expired active leases
redis.call("ZREMRANGEBYSCORE", activePaidKey, "-inf", nowMs)
redis.call("ZREMRANGEBYSCORE", activeFreeKey, "-inf", nowMs)

-- 2. Prune dead waiting tickets whose heartbeat expired
local stale = redis.call("ZRANGEBYSCORE", hbKey, "-inf", nowMs)
if #stale > 0 then
  for i = 1, #stale do
    local id = stale[i]
    redis.call("ZREM", waitUltraKey, id)
    redis.call("ZREM", waitPaidKey, id)
    redis.call("ZREM", waitFreeKey, id)
  end
  redis.call("ZREMRANGEBYSCORE", hbKey, "-inf", nowMs)
end

-- 3. Effective cap (respect AIMD 429 throttle if lower than configuredCap)
local effectiveCap = configuredCap
local aimdCap = tonumber(redis.call("HGET", aimdKey, "cap") or "0")
if aimdCap > 0 and aimdCap < effectiveCap then
  effectiveCap = math.max(1, aimdCap)
end

local freeReserved = 0
if freeReservedPct > 0 and effectiveCap >= 2 then
  freeReserved = math.max(1, math.floor(effectiveCap * freeReservedPct / 100))
  if freeReserved >= effectiveCap then
    freeReserved = effectiveCap - 1
  end
end

local activePaid = redis.call("ZCARD", activePaidKey)
local activeFree = redis.call("ZCARD", activeFreeKey)
local totalActive = activePaid + activeFree
local waitUltra = redis.call("ZCARD", waitUltraKey)
local waitPaid  = redis.call("ZCARD", waitPaidKey)
local waitFree  = redis.call("ZCARD", waitFreeKey)
local totalWait = waitUltra + waitPaid + waitFree
local avgMs = tonumber(redis.call("GET", avgMsKey) or "4500")
if avgMs < 1000 then avgMs = 1000 end

local myWaitKey = waitFreeKey
local myActiveKey = activeFreeKey
if tier == "ultra" then
  myWaitKey = waitUltraKey
  myActiveKey = activePaidKey
elseif tier == "paid" then
  myWaitKey = waitPaidKey
  myActiveKey = activePaidKey
end

-- If already holding an active lease (e.g. duplicate call), refresh it
if redis.call("ZSCORE", myActiveKey, ticketId) then
  redis.call("ZADD", myActiveKey, nowMs + leaseMs, ticketId)
  return {1, "acquired", 0, totalActive, effectiveCap, totalWait, avgMs}
end

local existingScore = redis.call("ZSCORE", myWaitKey, ticketId)

local function can_admit(isQueued, rank)
  if totalActive >= effectiveCap then return false end
  if isQueued and rank ~= 0 then return false end
  if tier == "ultra" then
    if not isQueued and waitUltra > 0 then return false end
    -- Work-conserving: paid/ultra can use reserved free slots if no free users are waiting
    if activePaid < (effectiveCap - freeReserved) or waitFree == 0 or activeFree >= freeReserved then
      return true
    end
    return false
  elseif tier == "paid" then
    if waitUltra > 0 then return false end
    if not isQueued and waitPaid > 0 then return false end
    if activePaid < (effectiveCap - freeReserved) or waitFree == 0 or activeFree >= freeReserved then
      return true
    end
    return false
  else
    -- free tier
    if not isQueued and waitFree > 0 then return false end
    -- Always allow up to freeReserved slots; allow beyond that if no ultra/paid waiting
    if activeFree < freeReserved or (waitUltra == 0 and waitPaid == 0) then
      return true
    end
    return false
  end
end

if not existingScore then
  if can_admit(false, 0) then
    redis.call("ZADD", myActiveKey, nowMs + leaseMs, ticketId)
    redis.call("EXPIRE", myActiveKey, math.ceil(leaseMs / 1000) + 60)
    return {1, "acquired", 0, totalActive + 1, effectiveCap, totalWait, avgMs}
  end
  if totalWait >= maxDepth then
    return {0, "queue_full", totalWait, totalActive, effectiveCap, totalWait, avgMs}
  end
  redis.call("ZADD", myWaitKey, nowMs, ticketId)
  redis.call("EXPIRE", myWaitKey, 600)
  redis.call("ZADD", hbKey, nowMs + heartbeatMs, ticketId)
  redis.call("EXPIRE", hbKey, 600)
  totalWait = totalWait + 1
  if tier == "ultra" then waitUltra = waitUltra + 1
  elseif tier == "paid" then waitPaid = waitPaid + 1
  else waitFree = waitFree + 1 end
else
  -- Refresh heartbeat for existing ticket without changing its queue arrival score
  redis.call("ZADD", hbKey, nowMs + heartbeatMs, ticketId)
  redis.call("EXPIRE", hbKey, 600)
  local rank = redis.call("ZRANK", myWaitKey, ticketId) or 0
  if can_admit(true, rank) then
    redis.call("ZREM", myWaitKey, ticketId)
    redis.call("ZREM", hbKey, ticketId)
    redis.call("ZADD", myActiveKey, nowMs + leaseMs, ticketId)
    redis.call("EXPIRE", myActiveKey, math.ceil(leaseMs / 1000) + 60)
    return {1, "acquired", 0, totalActive + 1, effectiveCap, math.max(0, totalWait - 1), avgMs}
  end
end

local myRank = redis.call("ZRANK", myWaitKey, ticketId) or 0
local position = myRank + 1
if tier == "paid" then
  position = waitUltra + myRank + 1
elseif tier == "free" and freeReserved == 0 then
  position = waitUltra + waitPaid + myRank + 1
end

return {0, "queued", position, totalActive, effectiveCap, totalWait, avgMs}
`;

const QUEUE_RELEASE_LUA = `
local activePaidKey = KEYS[1]
local activeFreeKey = KEYS[2]
local waitUltraKey  = KEYS[3]
local waitPaidKey   = KEYS[4]
local waitFreeKey   = KEYS[5]
local hbKey         = KEYS[6]
local aimdKey       = KEYS[7]
local avgMsKey      = KEYS[8]

local ticketId      = ARGV[1]
local durationMs    = tonumber(ARGV[2]) or 0
local succeeded     = tonumber(ARGV[3]) or 0
local configuredCap = tonumber(ARGV[4]) or 25

redis.call("ZREM", activePaidKey, ticketId)
redis.call("ZREM", activeFreeKey, ticketId)
redis.call("ZREM", waitUltraKey, ticketId)
redis.call("ZREM", waitPaidKey, ticketId)
redis.call("ZREM", waitFreeKey, ticketId)
redis.call("ZREM", hbKey, ticketId)

if durationMs > 200 and durationMs < 180000 then
  local prev = tonumber(redis.call("GET", avgMsKey) or "4500")
  local nextAvg = math.floor(prev * 0.8 + durationMs * 0.2)
  redis.call("SET", avgMsKey, nextAvg, "EX", 1800)
end

-- AIMD additive increase: after 5 consecutive clean completions, ramp throttled cap up by 1
if succeeded == 1 then
  local aimdCap = tonumber(redis.call("HGET", aimdKey, "cap") or "0")
  if aimdCap > 0 and aimdCap < configuredCap then
    local streak = tonumber(redis.call("HINCRBY", aimdKey, "ok_streak", 1))
    if streak >= 5 then
      local nextCap = aimdCap + 1
      if nextCap >= configuredCap then
        redis.call("DEL", aimdKey)
      else
        redis.call("HSET", aimdKey, "cap", nextCap, "ok_streak", 0)
        redis.call("EXPIRE", aimdKey, 600)
      end
    end
  end
end

return 1
`;

const QUEUE_THROTTLE_429_LUA = `
local aimdKey       = KEYS[1]
local nowMs         = tonumber(ARGV[1])
local configuredCap = tonumber(ARGV[2])

local last429 = tonumber(redis.call("HGET", aimdKey, "last_429_ms") or "0")
if (nowMs - last429) < 3000 then
  return tonumber(redis.call("HGET", aimdKey, "cap") or configuredCap)
end

local currentCap = tonumber(redis.call("HGET", aimdKey, "cap") or "0")
if currentCap <= 0 or currentCap > configuredCap then
  currentCap = configuredCap
end

local nextCap = math.max(2, math.floor(currentCap / 2))
if configuredCap == 1 then nextCap = 1 end

redis.call("HSET", aimdKey, "cap", nextCap, "ok_streak", 0, "last_429_ms", nowMs)
redis.call("EXPIRE", aimdKey, 600)
return nextCap
`;

export interface ProviderQueueParams {
  poolId: string;
  ticketId: string;
  tier: QueueTier;
  configuredCap: number;
  freeReservedPct: number;
  maxDepth: number;
}

export interface ProviderQueueStepResult {
  acquired: boolean;
  status: "acquired" | "queued" | "queue_full";
  position: number;
  activeCount: number;
  effectiveCap: number;
  totalWaiting: number;
  estimatedWaitSecs: number;
}

export async function stepProviderQueue(params: ProviderQueueParams): Promise<ProviderQueueStepResult> {
  const defaultAcquired: ProviderQueueStepResult = {
    acquired: true,
    status: "acquired",
    position: 0,
    activeCount: 1,
    effectiveCap: params.configuredCap,
    totalWaiting: 0,
    estimatedWaitSecs: 0,
  };

  if (!isUpstashConfigured()) return defaultAcquired;

  const p = params.poolId;
  const keys = [
    `openmi:q:active:paid:${p}`,
    `openmi:q:active:free:${p}`,
    `openmi:q:wait:ultra:${p}`,
    `openmi:q:wait:paid:${p}`,
    `openmi:q:wait:free:${p}`,
    `openmi:q:hb:${p}`,
    `openmi:q:aimd:${p}`,
    `openmi:q:pools`,
    `openmi:q:avg_ms:${p}`,
  ];

  const res = await redisCommand<[number, string, number, number, number, number, number]>([
    "EVAL",
    QUEUE_STEP_LUA,
    keys.length,
    ...keys,
    Date.now(),
    params.ticketId,
    params.tier,
    Math.max(1, Math.floor(params.configuredCap)),
    Math.max(0, Math.min(80, Math.floor(params.freeReservedPct))),
    Math.max(10, Math.floor(params.maxDepth)),
    QUEUE_LEASE_MS,
    QUEUE_HEARTBEAT_MS,
    p,
  ]);

  if (!Array.isArray(res) || res.length < 7) {
    return defaultAcquired;
  }

  const acquired = Number(res[0]) === 1;
  const rawStatus = String(res[1] ?? "acquired");
  const status: "acquired" | "queued" | "queue_full" =
    rawStatus === "queue_full" ? "queue_full" : acquired ? "acquired" : "queued";
  const position = Math.max(0, Number(res[2] ?? 0));
  const activeCount = Math.max(0, Number(res[3] ?? 0));
  const effectiveCap = Math.max(1, Number(res[4] ?? params.configuredCap));
  const totalWaiting = Math.max(0, Number(res[5] ?? 0));
  const avgMs = Math.max(1000, Number(res[6] ?? 4500));

  // Estimate wait: waves ahead * average stream duration
  const laneSlots =
    params.tier === "free" && params.freeReservedPct > 0
      ? Math.max(1, Math.floor((effectiveCap * params.freeReservedPct) / 100))
      : effectiveCap;
  const estimatedWaitSecs = acquired
    ? 0
    : Math.max(1, Math.ceil((Math.max(1, position) / Math.max(1, laneSlots)) * (avgMs / 1000)));

  return {
    acquired,
    status,
    position,
    activeCount,
    effectiveCap,
    totalWaiting,
    estimatedWaitSecs,
  };
}

export async function releaseProviderQueueSlot(
  poolId: string,
  ticketId: string,
  durationMs: number,
  succeeded: boolean,
  configuredCap: number,
): Promise<void> {
  if (!isUpstashConfigured()) return;
  const keys = [
    `openmi:q:active:paid:${poolId}`,
    `openmi:q:active:free:${poolId}`,
    `openmi:q:wait:ultra:${poolId}`,
    `openmi:q:wait:paid:${poolId}`,
    `openmi:q:wait:free:${poolId}`,
    `openmi:q:hb:${poolId}`,
    `openmi:q:aimd:${poolId}`,
    `openmi:q:avg_ms:${poolId}`,
  ];
  await redisCommand([
    "EVAL",
    QUEUE_RELEASE_LUA,
    keys.length,
    ...keys,
    ticketId,
    Math.max(0, Math.floor(durationMs)),
    succeeded ? 1 : 0,
    Math.max(1, Math.floor(configuredCap)),
  ]);
}

export async function recordProviderUpstream429(
  poolId: string,
  configuredCap: number,
): Promise<number | null> {
  if (!isUpstashConfigured()) return null;
  const res = await redisCommand<number>([
    "EVAL",
    QUEUE_THROTTLE_429_LUA,
    1,
    `openmi:q:aimd:${poolId}`,
    Date.now(),
    Math.max(1, Math.floor(configuredCap)),
  ]);
  return typeof res === "number" ? res : null;
}

