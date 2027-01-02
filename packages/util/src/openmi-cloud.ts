export * as OpenmiCloud from "./openmi-cloud.js"

import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { noTimeoutFetch } from "./no-timeout-fetch.js"

/** Production Openmi Cloud backend (Supabase project). */
export const DEFAULT_API_URL = "https://umjlmqeghfrfpduhkits.supabase.co"
/** Public publishable key for the production Supabase project; safe to embed in clients. */
export const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_5VfWWlMRio4X-dCfq8IZnw_oYPbh6db"

export const VERIFY_URL = "https://www.openmi.space/verify"
export const WEBSITE_URL = "https://www.openmi.space"
export const PAY_URL = "https://www.openmi.space/pay"
export const PROVIDER_URL = "https://www.openmi.space/provider"
export const DOCS_URL = "https://www.openmi.space/docs"

export class CloudError extends Error {
  readonly status?: number
  readonly code?: string
  readonly retryable: boolean

  constructor(message: string, options: { status?: number; code?: string; retryable?: boolean } = {}) {
    super(message)
    this.name = "OpenmiCloudError"
    this.status = options.status
    this.code = options.code
    this.retryable = options.retryable ?? false
  }
}

export interface Credentials {
  access_token: string
  refresh_token: string
  /** Unix epoch seconds. 0 means unknown (derived from the JWT `exp` claim). */
  expires_at: number
  user_id?: string
  email?: string
  api_base_url?: string
}

export interface OpenmiModel {
  id: string
  label?: string
  display_name?: string
  description?: string
  context_window?: number
  token_multiplier?: number
  credit_cost?: number
  paid_only?: boolean
  ultra_only?: boolean
  free_unlimited?: boolean
  supports_vision?: boolean
  requires_data_consent?: boolean
  data_consent_accepted?: boolean
  is_byok?: boolean
  provider_name?: string
  active?: boolean
}

export interface OpenmiCredits {
  balance: number
  plan: string
  wallet_credit?: number
  quota_wallet?: number
  pass_quota_remaining?: number
  pass_quota_total?: number
  daily_limit?: number | null
  daily_tokens_used?: number
  daily_token_limit?: number | null
  free_starter_quota?: number | null
  starter_quota_granted?: boolean
  starter_quota_status?: "unclaimed" | "granted" | "denied"
  starter_quota_denied_reason?: string | null
  is_paid?: boolean
  has_paid?: boolean
  paid_until?: string | null
  pass_expires_at?: string | null
  active_model?: string | null
  payment_link?: string | null
  pay_url?: string | null
  provider_url?: string | null
  [key: string]: unknown
}

export interface DeviceStart {
  device_code: string
  user_code: string
  verify_url: string
  expires_in: number
  interval: number
}

export type DevicePoll =
  | { status: "pending"; interval?: number }
  | { status: "slow_down"; interval?: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "approved"; credentials: Credentials }

export interface WebSearchResult {
  title: string
  url: string
  snippet: string
  published?: string
}

export function apiBaseUrl(): string {
  return (process.env.OPENMI_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, "")
}

export function supabaseAnonKey(): string {
  return process.env.OPENMI_SUPABASE_ANON_KEY?.trim() || DEFAULT_SUPABASE_ANON_KEY
}

export function credentialsPath(): string {
  const explicit = process.env.OPENMI_CREDENTIALS_FILE?.trim()
  return explicit || path.join(Global.Path.config, "credentials.json")
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

/** Reads the `exp` claim (unix seconds) from a JWT without verifying it. */
export function jwtExpiry(token: string): number | undefined {
  const payload = token.split(".")[1]
  if (!payload) return undefined
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/")
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4)
    const decoded = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as { exp?: unknown; sub?: unknown }
    return typeof decoded.exp === "number" && decoded.exp > 0 ? decoded.exp : undefined
  } catch {
    return undefined
  }
}

export function tokenExpiry(credentials: Credentials): number {
  if (credentials.expires_at > 0) return credentials.expires_at
  return jwtExpiry(credentials.access_token) ?? 0
}

export function isExpired(credentials: Credentials, skewSeconds = 60): boolean {
  const expiry = tokenExpiry(credentials)
  if (expiry === 0) return false
  return nowSeconds() + skewSeconds >= expiry
}

export async function readCredentials(): Promise<Credentials | undefined> {
  let raw: string
  try {
    raw = await fs.readFile(credentialsPath(), "utf8")
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Credentials>
    if (typeof parsed?.access_token !== "string" || parsed.access_token.length === 0) return undefined
    return {
      access_token: parsed.access_token,
      refresh_token: typeof parsed.refresh_token === "string" ? parsed.refresh_token : "",
      expires_at: typeof parsed.expires_at === "number" && Number.isFinite(parsed.expires_at) ? parsed.expires_at : 0,
      ...(typeof parsed.user_id === "string" && parsed.user_id ? { user_id: parsed.user_id } : {}),
      ...(typeof parsed.email === "string" && parsed.email ? { email: parsed.email } : {}),
      ...(typeof parsed.api_base_url === "string" && parsed.api_base_url ? { api_base_url: parsed.api_base_url } : {}),
    }
  } catch {
    return undefined
  }
}

export async function writeCredentials(credentials: Credentials): Promise<void> {
  const target = credentialsPath()
  await fs.mkdir(path.dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(temporary, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 })
  await fs.rename(temporary, target)
  await fs.chmod(target, 0o600).catch(() => {})
}

export async function clearCredentials(): Promise<void> {
  await fs.rm(credentialsPath(), { force: true }).catch(() => {})
}

function resolveClientHeaderPlatform(): "cli" | "desktop" {
  return detectClientPlatform() === "desktop" ? "desktop" : "cli"
}

function resolveClientHeaderVersion(): string {
  return clientAppVersion || process.env.OPENMI_VERSION?.trim() || ""
}

function headersWithAuth(token?: string, extra?: Record<string, string>): Headers {
  const headers = new Headers(extra)
  headers.set("apikey", supabaseAnonKey())
  headers.set("X-Openmi-Client", resolveClientHeaderPlatform())
  const version = resolveClientHeaderVersion()
  if (version) headers.set("X-Openmi-Version", version)
  if (token) headers.set("Authorization", `Bearer ${token}`)
  return headers
}

export interface ClientVersionStatus {
  allowed: boolean
  platform: string
  current_version: string
  min_version: string
  force_update: boolean
  reason: string
  download_url: string
  message: string
}

export function formatVersionOutdatedMessage(body: unknown, fallback?: string): string {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined
  const serverMsg = typeof record?.message === "string" ? record.message.trim() : ""
  const minVer = typeof record?.min_version === "string" ? record.min_version.trim() : ""
  const downloadUrl =
    typeof record?.download_url === "string" && record.download_url.trim()
      ? record.download_url.trim()
      : "https://www.openmi.space/download"
  const base =
    serverMsg ||
    fallback ||
    (minVer
      ? `Your Openmi CLI version is outdated. Minimum required version is v${minVer}.`
      : "Your Openmi CLI version is outdated and no longer supported.")
  return `${base}\nRun \`openmi upgrade\` or download the latest release at ${downloadUrl}.`
}

export async function checkClientVersion(timeoutMs = 4_000): Promise<ClientVersionStatus | undefined> {
  const platform = resolveClientHeaderPlatform()
  const version = resolveClientHeaderVersion()
  const signal = AbortSignal.timeout(timeoutMs)

  // 1. Primary: public client-version Edge Function
  const edgeUrl = `${apiBaseUrl()}/functions/v1/client-version?platform=${encodeURIComponent(platform)}&version=${encodeURIComponent(version)}`
  const edgeResponse = await fetch(edgeUrl, {
    method: "GET",
    headers: headersWithAuth(undefined, { accept: "application/json" }),
    signal,
  }).catch(() => undefined)

  if (edgeResponse?.ok) {
    const parsed = (await edgeResponse.json().catch(() => undefined)) as ClientVersionStatus | undefined
    if (parsed && typeof parsed.allowed === "boolean") return parsed
  }

  // If the primary request could not reach the server or already timed out, skip the fallback to avoid double latency.
  if (!edgeResponse || signal.aborted) return undefined

  // 2. Fallback: public SQL RPC check_client_version
  const rpcResponse = await fetch(`${apiBaseUrl()}/rest/v1/rpc/check_client_version`, {
    method: "POST",
    headers: headersWithAuth(undefined, {
      "content-type": "application/json",
      accept: "application/json",
    }),
    body: JSON.stringify({ p_platform: platform, p_version: version }),
    signal,
  }).catch(() => undefined)

  if (!rpcResponse?.ok) return undefined
  const rpcParsed = (await rpcResponse.json().catch(() => undefined)) as ClientVersionStatus | undefined
  if (rpcParsed && typeof rpcParsed.allowed === "boolean") return rpcParsed
  return undefined
}

function errorMessageFrom(body: unknown, fallback: string): string {
  if (!body || typeof body !== "object") return fallback
  const record = body as Record<string, unknown>
  for (const key of ["message", "msg", "error_description", "error"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return fallback
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => "")
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function postJson(input: {
  path: string
  body: unknown
  token?: string
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<Response> {
  const signal = input.timeoutMs
    ? AbortSignal.any([input.signal ?? new AbortController().signal, AbortSignal.timeout(input.timeoutMs)])
    : input.signal
  return fetch(`${apiBaseUrl()}${input.path}`, {
    method: "POST",
    headers: headersWithAuth(input.token, { "content-type": "application/json" }),
    body: JSON.stringify(input.body),
    signal,
  })
}

const refreshing = new Map<string, Promise<Credentials>>()

async function refreshCredentials(credentials: Credentials): Promise<Credentials> {
  if (!credentials.refresh_token) {
    throw new CloudError("Your Openmi session has expired. Run `openmi login` to sign in again.", {
      status: 401,
      code: "unauthorized",
    })
  }
  const key = `${apiBaseUrl()}:${credentials.refresh_token}`
  const existing = refreshing.get(key)
  if (existing) return existing
  const promise = (async () => {
    let response: Response
    try {
      response = await postJson({
        path: "/auth/v1/token?grant_type=refresh_token",
        body: { refresh_token: credentials.refresh_token },
        timeoutMs: 20_000,
      })
    } catch (cause) {
      throw new CloudError(
        `Could not reach Openmi Cloud to refresh your session: ${cause instanceof Error ? cause.message : String(cause)}`,
        { code: "network", retryable: true },
      )
    }
    const body = await parseBody(response)
    if (!response.ok) {
      if (response.status === 400 || response.status === 401) {
        throw new CloudError("Your Openmi session has expired. Run `openmi login` to sign in again.", {
          status: 401,
          code: "unauthorized",
        })
      }
      throw new CloudError(errorMessageFrom(body, `Could not refresh your Openmi session (HTTP ${response.status}).`), {
        status: response.status,
        retryable: response.status >= 500 || response.status === 429,
      })
    }
    const record = (body ?? {}) as Record<string, unknown>
    const accessToken = typeof record.access_token === "string" ? record.access_token : ""
    if (!accessToken) throw new CloudError("Openmi Cloud returned an invalid session refresh response.", { code: "invalid_response" })
    const expiresAt =
      typeof record.expires_at === "number" && record.expires_at > 0
        ? Math.floor(record.expires_at)
        : typeof record.expires_in === "number" && record.expires_in > 0
          ? nowSeconds() + Math.floor(record.expires_in)
          : (jwtExpiry(accessToken) ?? 0)
    const next: Credentials = {
      ...credentials,
      access_token: accessToken,
      refresh_token: typeof record.refresh_token === "string" && record.refresh_token ? record.refresh_token : credentials.refresh_token,
      expires_at: expiresAt,
      api_base_url: apiBaseUrl(),
    }
    await writeCredentials(next)
    return next
  })().finally(() => refreshing.delete(key))
  refreshing.set(key, promise)
  return promise
}

/** Returns valid stored credentials, refreshing the access token when it is about to expire. */
export async function getCredentials(): Promise<Credentials | undefined> {
  const credentials = await readCredentials()
  if (!credentials) return undefined
  if (!isExpired(credentials)) return credentials
  return refreshCredentials(credentials)
}

/** Throws a friendly error when the user is not signed in to Openmi Cloud. */
export async function requireCredentials(): Promise<Credentials> {
  const credentials = await getCredentials()
  if (!credentials) {
    throw new CloudError("You are not signed in to Openmi. Run `openmi login` to sign in.", {
      status: 401,
      code: "not_signed_in",
    })
  }
  return credentials
}

export async function startDeviceLogin(clientType: "cli" | "desktop" = "cli"): Promise<DeviceStart> {
  let response: Response
  try {
    response = await postJson({
      path: "/functions/v1/cli-auth/start",
      body: { client_type: clientType },
      timeoutMs: 20_000,
    })
  } catch (cause) {
    throw new CloudError(
      `Could not reach Openmi Cloud: ${cause instanceof Error ? cause.message : String(cause)}`,
      { code: "network", retryable: true },
    )
  }
  const body = (await parseBody(response)) as Record<string, unknown> | undefined
  if (!response.ok) {
    throw new CloudError(errorMessageFrom(body, `Could not start Openmi login (HTTP ${response.status}).`), {
      status: response.status,
      code: typeof body?.error === "string" ? body.error : undefined,
      retryable: response.status >= 500 || response.status === 429,
    })
  }
  const deviceCode = typeof body?.device_code === "string" ? body.device_code : ""
  const userCode = typeof body?.user_code === "string" ? body.user_code : ""
  if (!deviceCode || !userCode) throw new CloudError("Openmi Cloud returned an invalid login response.", { code: "invalid_response" })
  const verifyUrl =
    typeof body?.verify_url === "string" && body.verify_url
      ? body.verify_url
      : `${VERIFY_URL}?code=${encodeURIComponent(userCode)}&client=${encodeURIComponent(clientType)}`
  return {
    device_code: deviceCode,
    user_code: userCode,
    verify_url: verifyUrl,
    expires_in: typeof body?.expires_in === "number" ? body.expires_in : 600,
    interval: typeof body?.interval === "number" ? body.interval : 5,
  }
}

export async function pollDeviceLogin(deviceCode: string): Promise<DevicePoll> {
  let response: Response
  try {
    response = await postJson({
      path: "/functions/v1/cli-auth/poll",
      body: { device_code: deviceCode },
      timeoutMs: 20_000,
    })
  } catch (cause) {
    throw new CloudError(
      `Could not reach Openmi Cloud: ${cause instanceof Error ? cause.message : String(cause)}`,
      { code: "network", retryable: true },
    )
  }
  const body = (await parseBody(response)) as Record<string, unknown> | undefined
  const status = typeof body?.status === "string" ? body.status : ""
  if (status === "pending") {
    return { status: "pending", interval: typeof body?.interval === "number" ? body.interval : undefined }
  }
  if (status === "slow_down") {
    return { status: "slow_down", interval: typeof body?.interval === "number" ? body.interval : undefined }
  }
  if (status === "denied") return { status: "denied" }
  if (status === "approved") {
    const accessToken = typeof body?.access_token === "string" ? body.access_token : ""
    if (!accessToken) throw new CloudError("Openmi Cloud approved the login without a token.", { code: "invalid_response" })
    const refreshToken = typeof body?.refresh_token === "string" ? body.refresh_token : ""
    const user = (body?.user && typeof body.user === "object" ? body.user : {}) as Record<string, unknown>
    const expiresAt =
      typeof body?.expires_at === "number" && body.expires_at > 0
        ? Math.floor(body.expires_at)
        : (jwtExpiry(accessToken) ?? 0)
    return {
      status: "approved",
      credentials: {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_at: expiresAt,
        ...(typeof user.id === "string" && user.id ? { user_id: user.id } : {}),
        ...(typeof user.email === "string" && user.email ? { email: user.email } : {}),
        api_base_url: apiBaseUrl(),
      },
    }
  }
  if (status === "expired" || response.status === 410 || response.status === 404) return { status: "expired" }
  throw new CloudError(errorMessageFrom(body, `Openmi login failed (HTTP ${response.status}).`), {
    status: response.status,
    code: typeof body?.error === "string" ? body.error : undefined,
    retryable: response.status >= 500 || response.status === 429,
  })
}

export interface CloudUser {
  id: string
  email?: string
  created_at?: string
  user_metadata?: Record<string, unknown>
  [key: string]: unknown
}

export async function whoami(): Promise<CloudUser | undefined> {
  const credentials = await getCredentials()
  if (!credentials) return undefined
  const response = await fetch(`${apiBaseUrl()}/auth/v1/user`, {
    headers: headersWithAuth(credentials.access_token),
    signal: AbortSignal.timeout(20_000),
  })
  if (response.status === 401 || response.status === 403) {
    // The access token may have been revoked; retry once with a forced refresh.
    const refreshed = await refreshCredentials(credentials)
    const retry = await fetch(`${apiBaseUrl()}/auth/v1/user`, {
      headers: headersWithAuth(refreshed.access_token),
      signal: AbortSignal.timeout(20_000),
    })
    if (!retry.ok) throw new CloudError("Your Openmi session has expired. Run `openmi login` to sign in again.", { status: 401, code: "unauthorized" })
    return parseUser(await parseBody(retry))
  }
  if (!response.ok) {
    throw new CloudError(`Could not load your Openmi account (HTTP ${response.status}).`, { status: response.status })
  }
  return parseUser(await parseBody(response))
}

function parseUser(body: unknown): CloudUser | undefined {
  if (!body || typeof body !== "object") return undefined
  const user = body as Record<string, unknown>
  const id = typeof user.id === "string" ? user.id : typeof user.sub === "string" ? user.sub : ""
  if (!id) return undefined
  return {
    ...user,
    id,
    ...(typeof user.email === "string" ? { email: user.email } : {}),
    ...(typeof user.created_at === "string" ? { created_at: user.created_at } : {}),
    ...(user.user_metadata && typeof user.user_metadata === "object"
      ? { user_metadata: user.user_metadata as Record<string, unknown> }
      : {}),
  }
}

const NEW_USER_SIGNUP_WINDOW_MS = 15 * 60 * 1000

/**
 * Records `signup_platform` on brand-new Openmi accounts (same 15 minute window as the Android client).
 * Best effort: failures never block login.
 */
export async function stampSignupPlatform(platform = "cli"): Promise<boolean> {
  try {
    const credentials = await getCredentials()
    if (!credentials) return false
    const user = await whoami()
    if (!user) return false
    const existing = typeof user.user_metadata?.signup_platform === "string" ? user.user_metadata.signup_platform.trim() : ""
    if (existing) return false
    const created = user.created_at ? Date.parse(user.created_at) : Number.NaN
    if (!Number.isFinite(created)) return false
    const age = Date.now() - created
    if (age < -60_000 || age > NEW_USER_SIGNUP_WINDOW_MS) return false
    const response = await fetch(`${apiBaseUrl()}/auth/v1/user`, {
      method: "PUT",
      headers: headersWithAuth(credentials.access_token, { "content-type": "application/json" }),
      body: JSON.stringify({ data: { signup_platform: platform } }),
      signal: AbortSignal.timeout(10_000),
    })
    return response.ok
  } catch {
    return false
  }
}

const PROCESS_SESSION_ID = randomBytes(8).toString("hex")
let clientAppVersion = ""
let cachedVisitorId: string | undefined

export function setClientVersion(version: string): void {
  const cleaned = version.trim()
  if (cleaned) clientAppVersion = cleaned
}

function telemetrySettingsPath(): string {
  return path.join(Global.Path.config, "telemetry.json")
}

async function isTelemetryEnabledInSettings(): Promise<boolean> {
  try {
    const raw = await fs.readFile(telemetrySettingsPath(), "utf8")
    const parsed = JSON.parse(raw) as { enabled?: unknown }
    return parsed?.enabled !== false
  } catch {
    return true
  }
}

export async function setTelemetryEnabled(enabled: boolean): Promise<void> {
  const file = telemetrySettingsPath()
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `${JSON.stringify({ enabled: Boolean(enabled) }, null, 2)}\n`, { mode: 0o600 })
}

function isTelemetryDisabledByEnv(): boolean {
  const opt = (process.env.OPENMI_TELEMETRY ?? "").trim().toLowerCase()
  if (opt === "0" || opt === "false" || opt === "off" || opt === "no") return true
  const dnt = (process.env.DO_NOT_TRACK ?? "").trim().toLowerCase()
  return dnt === "1" || dnt === "true"
}

function detectClientPlatform(): string {
  const explicit = (process.env.OPENMI_CLIENT_PLATFORM ?? process.env.OPENMI_CLIENT ?? process.env.OPENCODE_CLIENT ?? "")
    .trim()
    .toLowerCase()
  if (explicit === "desktop" || explicit === "rune") return "desktop"
  if (explicit === "termux") return "termux"
  if (explicit === "cli" || explicit === "tui") return "cli"
  if ((process.env.PREFIX ?? "").includes("com.termux") || Boolean(process.env.TERMUX_VERSION)) return "termux"
  return "cli"
}

function detectClientOs(): string {
  if (detectClientPlatform() === "termux") return "termux"
  if (process.platform === "win32") return "windows"
  if (process.platform === "darwin") return "macos"
  if (process.platform === "linux") return "linux"
  return "unknown"
}

function detectLocaleCountry(): string | undefined {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale || ""
    const match = locale.match(/[-_]([A-Z]{2})(?:\b|[-_])/i)
    if (!match) return undefined
    const code = match[1].toUpperCase()
    return /^[A-Z]{2}$/.test(code) ? code : undefined
  } catch {
    return undefined
  }
}

function detectRegion(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
  } catch {
    return undefined
  }
}

async function getOrCreateVisitorId(): Promise<string> {
  if (cachedVisitorId) return cachedVisitorId
  const file = path.join(Global.Path.state, "analytics-id")
  try {
    const existing = (await fs.readFile(file, "utf8")).trim()
    if (existing.length >= 8) {
      cachedVisitorId = existing.slice(0, 64)
      return cachedVisitorId
    }
  } catch {
    // Generate a new anonymous install ID below.
  }
  const generated = randomBytes(12).toString("hex")
  cachedVisitorId = generated
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, `${generated}\n`, { mode: 0o600 })
  } catch {
    // Non-fatal: still use generated ID in memory for this session.
  }
  return generated
}

export async function trackEvent(event: string, props: Record<string, unknown> = {}, pathValue = ""): Promise<void> {
  if (isTelemetryDisabledByEnv()) return
  if (!(await isTelemetryEnabledInSettings())) return
  try {
    const platform = detectClientPlatform()
    const os = detectClientOs()
    const visitorId = await getOrCreateVisitorId()
    const credentials = await readCredentials()
    const token =
      credentials && (!credentials.expires_at || credentials.expires_at > nowSeconds() - 30)
        ? credentials.access_token
        : undefined
    const country = detectLocaleCountry()
    const region = detectRegion()
    const modelId = typeof props.model_id === "string" ? props.model_id : undefined
    const modelTier = typeof props.model_tier === "string" ? props.model_tier : undefined
    const feature = typeof props.feature === "string" ? props.feature : undefined
    const version =
      (typeof props.app_version === "string" && props.app_version.trim()) ||
      clientAppVersion ||
      process.env.OPENMI_VERSION?.trim() ||
      undefined

    await postJson({
      path: "/functions/v1/track",
      token,
      body: {
        event,
        path: pathValue || `/${platform}`,
        session_id: PROCESS_SESSION_ID,
        visitor_id: visitorId,
        platform,
        os,
        device_type: platform === "desktop" ? "desktop" : "terminal",
        browser: platform === "desktop" ? "app" : "cli",
        arch: process.arch,
        ...(version ? { app_version: version } : {}),
        ...(country ? { country } : {}),
        ...(region ? { region } : {}),
        ...(modelId ? { model_id: modelId } : {}),
        ...(modelTier ? { model_tier: modelTier } : {}),
        ...(feature ? { feature } : {}),
        props,
      },
      timeoutMs: 6_000,
    })
  } catch {
    // Analytics are best effort.
  }
}

export async function trackModel(
  modelId: string,
  modelTier = "unknown",
  props: Record<string, unknown> = {},
): Promise<void> {
  const cleaned = modelId.trim()
  if (!cleaned) return
  return trackEvent("model_used", { ...props, model_id: cleaned, model_tier: modelTier })
}

export async function trackFeature(feature: string, props: Record<string, unknown> = {}): Promise<void> {
  const cleaned = feature.trim().toLowerCase()
  if (!cleaned) return
  return trackEvent("feature_used", { ...props, feature: cleaned })
}

const ALWAYS_REPORT_BUG_PATTERNS = [
  /\bcontent\s+must\s+be\s+a\s+string\b/i,
  /\bis\s+not\s+in\s+the\s+configured\s+model\s+catalog\b/i,
  /\bupstream\s+provider\s+returned\s+an?\s+empty\s+response\b/i,
]

const NON_BUG_ERROR_PATTERNS = [
  /\b(quota\s*(exhausted|exceeded|depleted|reached|limit|used|denied)|out of quota|no quota|insufficient\s*(quota|credits?|balance|coins?|tokens?|funds?)|not enough\s*(credits?|coins?|quota|balance)|daily\s*(token\s*)?limit|monthly\s*limit|usage\s*limit|token\s*limit|starter[_\s-]?quota|claim[_\s-]?starter|free\s*tier|paid[_\s-]?only|ultra[_\s-]?only|upgrade\s*(required|to\s+|your\s+plan)|plan\s*(required|limit)|pass\s*expired|subscription\s*expired|payment\s*required|http\s*402)\b/i,
  /\b(rate[_\s-]?limit(?:ed|ing)?|too many requests|slow[_\s-]?down|queue[_\s-]?timeout|queue wait timed out|concurrency[_\s-]?limit|high traffic|try again in\s+\d|cooldown|http\s*429)\b/i,
  /\b(not[_\s-]?signed[_\s-]?in|please sign in|sign in to|log in to|login\s*(required|denied|expired)|session\s*(has\s*)?expired|invalid\s*(login|credentials?|email|password|otp|code|token|voucher|discount)|wrong\s*password|incorrect\s*password|email not confirmed|already\s*(registered|exists)|account\s*(already|banned|suspended|disabled|locked)|user\s*banned|banned|suspended|unauthorized|forbidden|access\s*denied|admin access denied|passphrase|oauth[_\s-]?state[_\s-]?expired|data\s*consent|consent\s*required|accept[_\s-]?data[_\s-]?consent|version[_\s-]?outdated|update\s*required|minimum required version|outdated\s*(version|client|app|cli)|device\s*code\s*expired|authorization\s*denied|http\s*(401|403|426))\b/i,
  /\b(aborted|aborterror|user\s*cancell?ed|cancell?ed\s*by\s*user|request\s*(was\s*)?aborted|rejected\s*by\s*user|permission\s*denied\s*by\s*user|nothing to undo|no assistant messages|leave shell mode|unknown command|doesn't support images|does not support images|enter a valid|enter a url|please enter|is required|required field|must be at least|voucher\s*expired|discount\s*expired|file\s*too\s*large|image\s*too\s*large|payload\s*too\s*large|http\s*413|no internet|offline|you are offline)\b/i,
  // Auth cooldowns, input validation, duplicate account linking, and /verify code errors.
  /\b(for security purposes,\s*you can only request this after|unable to validate email address(?::\s*invalid format)?|identity is already linked to another user|code is invalid,?\s*already used,?\s*or expired|base url must be a valid https url)\b/i,
  // Third-party BYOK mistakes, upstream model unavailability, and Free API pool cooldowns.
  /\b(?:byok|custom)\s+provider\b[\s\S]*?(?:(?:http\s*|status(?:\s+code)?\s*|\()(?:404|503)\b|\b(?:404\s+page\s+not\s+found|not\s+found|does\s+not\s+exist|is\s+not\s+recognized|model_unavailable|no\s+compatible\s+model\s+available|temporarily\s+unavailable)\b)/i,
  /\b(?:404\s+page\s+not\s+found|model_unavailable|the\s+model\s+is\s+temporarily\s+unavailable|no\s+compatible\s+model\s+available|no\s+available\s+auto\s+model\s+responded|all\s+free\s+api\s+providers\s+are\s+on\s+a\s+(?:\d+-?minute\s+)?timeout)\b|\b(?:the\s+)?model\s+["'`]?[^\s"'`,:;]+["'`]?\s+(?:does\s+not\s+exist|is\s+not\s+recognized)\b/i,
  // Transient DNS/offline network drops, GitHub update-check blips, and diagnostic test errors.
  /\b(?:dns\s+error:\s*failed\s+to\s+lookup\s+address\s+information|no\s+address\s+associated\s+with\s+hostname|name\s+or\s+service\s+not\s+known|unable\s+to\s+resolve\s+host|failed\s+to\s+connect\s+to|error\s+reading\s+a\s+body\s+from\s+connection|software\s+caused\s+connection\s+abort|sockettimeoutexception|(?:connect|connection|read|write|request|network|socket)\s+timed?\s*out|github\s+releases(?:\s+is)?\s+temporarily\s+unavailable|download\s+server\s+temporarily\s+unavailable)\b/i,
  /\bupdate\s+check\s+failed:[\s\S]*?(?:\b(?:503|504)\b|\btimed?\s*out\b|\btimeout\b|\bsoftware\s+caused\s+connection\s+abort\b|\btemporarily\s+unavailable\b)/i,
  /\bdiagnostics\b[\s\S]*?\btest\s+error\b|\btest\s+error\b[\s\S]*?\bdiagnostics\b/i,
]

const NON_BUG_EXACT_MESSAGE_PATTERNS = [
  /^(?:(?:update\s+check\s+failed:\s*)?timeout|timed\s+out)\.?$/i,
]

const MAX_SESSION_ERROR_REPORTS = 3
const reportedErrors = new Set<string>()

function isDiagnosticOrTestMode(): boolean {
  const env = process.env
  if (env.NODE_ENV === "test" || env.BUN_ENV === "test" || env.VITEST || env.JEST_WORKER_ID) return true
  const diagnostic = (env.OPENMI_DIAGNOSTIC ?? env.OPENMI_DIAGNOSTICS ?? "").trim().toLowerCase()
  if (diagnostic === "1" || diagnostic === "true" || diagnostic === "yes" || diagnostic === "on") return true
  return process.argv.some((arg) => arg === "--diagnostic" || arg === "--diagnostics")
}

export function isReportableBugError(message: string, context = ""): boolean {
  const clean = message.trim()
  if (clean.length < 3) return false
  const combined = `${context} ${clean}`
  if (ALWAYS_REPORT_BUG_PATTERNS.some((pattern) => pattern.test(combined))) return true
  if (NON_BUG_EXACT_MESSAGE_PATTERNS.some((pattern) => pattern.test(clean))) return false
  return !NON_BUG_ERROR_PATTERNS.some((pattern) => pattern.test(combined))
}

export async function reportError(
  message: string,
  context = "cli",
  options: { path?: string; platform?: "cli" | "desktop"; timeoutMs?: number } = {},
): Promise<{ sent: boolean; notified: boolean }> {
  const safeMessage = message.trim().slice(0, 500)
  const safeContext = context.trim().slice(0, 96) || "cli"
  if (!isReportableBugError(safeMessage, safeContext)) return { sent: false, notified: false }
  if (isDiagnosticOrTestMode()) return { sent: false, notified: false }
  if (isTelemetryDisabledByEnv()) return { sent: false, notified: false }
  if (!(await isTelemetryEnabledInSettings())) return { sent: false, notified: false }

  const key = safeMessage.toLowerCase()
  if (reportedErrors.size >= MAX_SESSION_ERROR_REPORTS || reportedErrors.has(key)) {
    return { sent: false, notified: false }
  }
  reportedErrors.add(key)

  const platform = options.platform ?? (detectClientPlatform() === "desktop" ? "desktop" : "cli")
  const version = clientAppVersion || process.env.OPENMI_VERSION?.trim() || ""

  const response = await postJson({
    path: "/functions/v1/track",
    body: {
      event: "error_report",
      path: options.path ?? "",
      props: {
        platform,
        message: safeMessage,
        context: safeContext,
        app_version: version.slice(0, 40),
      },
    },
    timeoutMs: options.timeoutMs ?? 6_000,
  }).catch(() => undefined)

  if (!response?.ok) return { sent: false, notified: false }
  const body = (await parseBody(response)) as { ok?: unknown; ignored?: unknown; notified?: unknown } | undefined
  if (!body?.ok || body.ignored === true) return { sent: false, notified: false }
  return { sent: true, notified: body.notified === true }
}

export async function logout(): Promise<{ remote: boolean }> {
  const credentials = await readCredentials()
  await clearCredentials()
  if (!credentials) return { remote: false }
  try {
    const response = await fetch(`${apiBaseUrl()}/auth/v1/logout?scope=local`, {
      method: "POST",
      headers: headersWithAuth(credentials.access_token),
      signal: AbortSignal.timeout(8_000),
    })
    return { remote: response.ok }
  } catch {
    return { remote: false }
  }
}

export async function fetchModels(token?: string | null): Promise<OpenmiModel[]> {
  const request = (bearer?: string | null) =>
    fetch(`${apiBaseUrl()}/functions/v1/models`, {
      headers: headersWithAuth(bearer ?? undefined, { accept: "application/json" }),
      signal: AbortSignal.timeout(20_000),
    })
  let credentials: Credentials | undefined
  if (token === undefined) {
    try {
      credentials = await getCredentials()
    } catch {
      credentials = undefined
    }
  }
  const bearer = token === undefined ? credentials?.access_token : token
  let response = await request(bearer)
  if ((response.status === 401 || response.status === 403) && bearer) {
    response = await request(undefined)
  }
  if (!response.ok) {
    throw new CloudError(`Could not load Openmi models (HTTP ${response.status}).`, {
      status: response.status,
      retryable: response.status >= 500 || response.status === 429,
    })
  }
  const body = await parseBody(response)
  if (!Array.isArray(body)) return []
  return body.filter((item): item is OpenmiModel => {
    return Boolean(item && typeof item === "object" && typeof (item as OpenmiModel).id === "string" && (item as OpenmiModel).id)
  })
}

const starterClaimAttempted = new Set<string>()

async function computeCliDeviceId(): Promise<string> {
  const linuxId = await fs
    .readFile("/etc/machine-id", "utf8")
    .catch(() => fs.readFile("/var/lib/dbus/machine-id", "utf8").catch(() => ""))
  const macs = Object.values(os.networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => !entry.internal && Boolean(entry.mac) && entry.mac !== "00:00:00:00:00:00")
    .map((entry) => entry.mac.toLowerCase())
    .sort()
  const seed = [
    "openmi-cli-v1",
    linuxId.trim(),
    os.platform(),
    os.arch(),
    os.hostname(),
    os.cpus()[0]?.model ?? "",
    macs[0] ?? "",
  ].join("|")
  return `cli:${createHash("sha256").update(seed).digest("hex")}`
}

export async function claimStarterQuota(accessToken?: string): Promise<{
  status: string
  granted_units: number
  quota_wallet?: number
  reason?: string
} | null> {
  const token = accessToken ?? (await requireCredentials()).access_token
  const deviceId = await computeCliDeviceId()
  const response = await fetch(`${apiBaseUrl()}/functions/v1/claim-starter`, {
    method: "POST",
    headers: headersWithAuth(token, { "content-type": "application/json", accept: "application/json" }),
    body: JSON.stringify({ platform: "cli", device_id: deviceId }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null)
  if (!response) return null
  if (!response.ok && response.status !== 403) return null
  const body = (await parseBody(response)) as Record<string, unknown> | undefined
  return {
    status: String(body?.status ?? (response.ok ? "granted" : "denied")),
    granted_units: Number(body?.granted_units ?? 0),
    quota_wallet: typeof body?.quota_wallet === "number" ? body.quota_wallet : undefined,
    reason: typeof body?.reason === "string" ? body.reason : undefined,
  }
}

export async function fetchCredits(): Promise<OpenmiCredits> {
  const credentials = await requireCredentials()
  const response = await fetch(`${apiBaseUrl()}/functions/v1/credits`, {
    headers: headersWithAuth(credentials.access_token, { accept: "application/json" }),
    signal: AbortSignal.timeout(20_000),
  })
  const body = await parseBody(response)
  if (response.status === 401) {
    throw new CloudError("Your Openmi session has expired. Run `openmi login` to sign in again.", { status: 401, code: "unauthorized" })
  }
  if (!response.ok) {
    throw new CloudError(errorMessageFrom(body, `Could not load your Openmi credits (HTTP ${response.status}).`), {
      status: response.status,
      retryable: response.status >= 500 || response.status === 429,
    })
  }
  const credits = body as OpenmiCredits
  const status = credits.starter_quota_status ?? (credits.starter_quota_granted ? "granted" : "unclaimed")
  const userKey = credentials.user_id || credentials.email || "default"
  if (credits.starter_quota_granted || status !== "unclaimed" || starterClaimAttempted.has(userKey)) {
    return credits
  }
  starterClaimAttempted.add(userKey)
  const claim = await claimStarterQuota(credentials.access_token)
  if (!claim) return credits
  if (claim.status === "granted" || claim.status === "already_granted") {
    return {
      ...credits,
      quota_wallet: claim.quota_wallet ?? (credits.quota_wallet ?? 0) + claim.granted_units,
      starter_quota_granted: true,
      starter_quota_status: "granted",
    }
  }
  if (claim.status === "denied") {
    return {
      ...credits,
      starter_quota_status: "denied",
    }
  }
  return credits
}

export async function searchWeb(
  input: { query: string; max_results?: number; domains?: string[]; recency?: string },
  signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const credentials = await requireCredentials()
  const response = await postJson({
    path: "/functions/v1/search",
    body: input,
    token: credentials.access_token,
    signal,
    timeoutMs: 25_000,
  })
  const body = (await parseBody(response)) as { results?: unknown; message?: string; error?: string } | undefined
  if (!response.ok) {
    if (response.status === 401) {
      throw new CloudError("Your Openmi session has expired. Run `openmi login` to sign in again.", { status: 401, code: "unauthorized" })
    }
    throw new CloudError(errorMessageFrom(body, `Openmi web search failed (HTTP ${response.status}).`), {
      status: response.status,
      retryable: response.status >= 500 || response.status === 429,
    })
  }
  if (!Array.isArray(body?.results)) return []
  return body.results.flatMap((raw): WebSearchResult[] => {
    if (!raw || typeof raw !== "object") return []
    const item = raw as Record<string, unknown>
    if (typeof item.url !== "string") return []
    return [
      {
        url: item.url,
        title: typeof item.title === "string" ? item.title : item.url,
        snippet: typeof item.snippet === "string" ? item.snippet : typeof item.content === "string" ? item.content : "",
        ...(typeof item.published === "string" ? { published: item.published } : {}),
      },
    ]
  })
}

export interface ChatToolCall {
  id: string
  type: "function"
  function: {
    name: string
    arguments: string
  }
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool"
  content: string | null | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>
  tool_calls?: ChatToolCall[]
  tool_call_id?: string
  name?: string
}

export interface ChatTool {
  type: "function"
  function: { name: string; description?: string; parameters: unknown }
}

export interface ChatRequest {
  model: string
  stream: true
  messages: ChatMessage[]
  reasoning_effort?: "low" | "medium" | "high"
  allowed_tools?: string[]
  tools?: ChatTool[]
}

export interface ChatOptions {
  queueTicket?: string
}

export async function chat(request: ChatRequest, signal?: AbortSignal, options?: ChatOptions): Promise<Response> {
  const credentials = await requireCredentials()
  const payload = JSON.stringify(request)
  const extra: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
    ...(options?.queueTicket ? { "X-Openmi-Queue-Ticket": options.queueTicket } : {}),
  }
  const send = (token: string) =>
    noTimeoutFetch(`${apiBaseUrl()}/functions/v1/chat`, {
      method: "POST",
      headers: headersWithAuth(token, extra),
      body: payload,
      signal,
    })

  const response = await send(credentials.access_token)
  if (response.status !== 401 || !credentials.refresh_token) return response

  const cloned = (await response.clone().json().catch(() => undefined)) as Record<string, unknown> | undefined
  const code = typeof cloned?.error === "string" ? cloned.error : typeof cloned?.code === "string" ? cloned.code : ""
  if (code === "upstream_error" || code === "byok_upstream_error") return response

  try {
    const refreshed = await refreshCredentials(credentials)
    return await send(refreshed.access_token)
  } catch {
    return response
  }
}
