export * as CodeModeApi from "./api.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer } from "effect"

export interface Interface {
  readonly fetch: (request: Request) => Effect.Effect<Response, Error>
}

/** Sends a Code Mode `openmi://` request to this process's Openmi API. The server provides the real one. */
export class Service extends Context.Service<Service, Interface>()("@openmi/CodeModeApi") {}

const failing = (message: string): Interface => ({ fetch: () => Effect.fail(new Error(message)) })

export const unavailable = failing("openmi:// URLs are unavailable in this environment.")

export const disabled = failing(
  'openmi:// URLs are off. In a local or dev build, enable them with OPENMI_FLAGS=openmi_api or "experimental": { "openmi_api": true }.',
)

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.succeed(Service, unavailable),
  deps: [],
})

export const origin = "http://openmi.local"

/**
 * Curated Openmi API endpoints exposed to `openmi://` and documented in `skill://openmi/api.md`, as
 * `METHOD /path`. A trailing `*` matches the path itself or any child segment; `/*` matches only child segments.
 * Anything not listed, including new routes, stays out until it is added here.
 */
export const allowed = [
  // Sessions: hand work to other sessions, follow it and answer what they ask.
  "GET /api/session",
  "POST /api/session",
  "GET /api/session/active",
  "GET /api/session/{sessionID}",
  "PATCH /api/session/{sessionID}",
  "DELETE /api/session/{sessionID}",
  "POST /api/session/{sessionID}/fork",
  "POST /api/session/{sessionID}/agent",
  "POST /api/session/{sessionID}/model",
  "POST /api/session/{sessionID}/prompt",
  "POST /api/session/{sessionID}/command",
  "POST /api/session/{sessionID}/synthetic",
  "POST /api/session/{sessionID}/compact",
  "POST /api/session/{sessionID}/interrupt",
  "POST /api/session/{sessionID}/generate",
  "POST /api/experimental/session/{sessionID}/wait",
  "GET /api/session/{sessionID}/context",
  "GET /api/session/{sessionID}/diff",
  "* /api/session/{sessionID}/inbox*",
  "GET /api/session/{sessionID}/message*",
  "GET /api/session/{sessionID}/form*",
  "POST /api/session/{sessionID}/form/{formID}/reply",
  "GET /api/session/{sessionID}/permission*",
  "GET /api/form",
  "GET /api/permission/request",
  // Scheduling and background jobs.
  "* /api/experimental/automation*",
  "GET /api/experimental/job",
  "POST /api/experimental/job/{id}/cancel",
  // Where the session is: location, projects, worktrees and version control.
  "* /api/location*",
  "* /api/project*",
  "* /api/worktree*",
  "* /api/vcs*",
  // What's available.
  "GET /api/info",
  "GET /api/agent*",
  "GET /api/command",
  "GET /api/skill",
  "GET /api/model*",
  "GET /api/provider*",
  "GET /api/reference",
  "GET /api/experimental/usage/limits",
  "GET /api/mcp",
  "GET /api/mcp/resource",
  "POST /api/experimental/mcp/{server}/connect",
  "POST /api/experimental/mcp/{server}/disconnect",
  "GET /api/plugin",
  "POST /api/plugin/check",
  // Generation (excluding the deprecated `POST /api/experimental/generate`), and the stored blobs it returns.
  "* /api/experimental/generate/*",
  "* /api/experimental/blob*",
] as const

// HEAD and OPTIONS are intentionally omitted: no OpenAPI route declares them, and HttpRouter auto-routes HEAD to GET,
// which would bypass `openmi api get ...` permission deny rules.
const allowedMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"])

const parsedAllowed = allowed.map((pattern) => {
  const space = pattern.indexOf(" ")
  const method = pattern.slice(0, space)
  const raw = pattern.slice(space + 1)
  const childOnly = raw.endsWith("/*")
  const prefix = childOnly || raw.endsWith("*")
  const base = childOnly ? raw.slice(0, -2) : prefix ? raw.slice(0, -1) : raw
  return { method, segments: base.split("/"), prefix, childOnly }
})

/** Whether a concrete request pathname (without query string) matches {@link allowed}. */
export function allows(method: string, pathname: string) {
  return matches(method, pathname, false)
}

/** Whether an OpenAPI (`{param}`) or HttpRouter (`:param`) route template matches {@link allowed}. */
export function allowsRoute(method: string, route: string) {
  return matches(method, route, true)
}

function matches(method: string, target: string, template: boolean) {
  if (!allowedMethods.has(method)) return false
  const actual = target.split("/")
  return parsedAllowed.some((entry) => {
    if (entry.method !== "*" && entry.method !== method) return false
    const min = entry.segments.length + (entry.childOnly ? 1 : 0)
    if (entry.prefix ? actual.length < min : actual.length !== entry.segments.length) return false
    return entry.segments.every((expected, i) => {
      const segment = actual[i]!
      if (!expected.startsWith("{")) return segment === expected
      if (template) return segment === expected || segment === `:${expected.slice(1, -1)}`
      return segment.length > 0
    })
  })
}

export function disallowed(method: string, route: string) {
  return `openmi:// does not expose ${method} ${route}. It only exposes a curated subset of the Openmi API (see skill://openmi/api.md); use a built-in tool or the \`openmi api\` CLI instead.`
}

// RFC 3986 unreserved characters (`A-Z`, `a-z`, `0-9`, `-`, `.`, `_`, `~`). `encodeURIComponent` never encodes them,
// and the router decodes them before matching, so rejecting encoded forms keeps permission checks aligned with routing.
const encodedUnreserved = /%(?:2[de]|3[0-9]|4[1-9a-f]|5[0-9af]|6[1-9a-f]|7[0-9ae])/i

// RFC 3986 sub-delims (except `;`, which the router splits queries on) plus `:`, `@`, `[`, `]`, and `|` — the
// characters WHATWG URL leaves literal in a pathname and the router decodes identically. Decoding them and uppercasing
// remaining hex digits gives one canonical spelling without breaking callers that pass `encodeURIComponent(id)`.
const safePathSubDelims = new Set([
  "21",
  "24",
  "26",
  "27",
  "28",
  "29",
  "2A",
  "2B",
  "2C",
  "3A",
  "3D",
  "40",
  "5B",
  "5D",
  "7C",
])

/**
 * The canonical API path and query an `openmi:///api/...` URL names.
 * Only that form is accepted: no host (which keeps `openmi://<host>/` free for reaching another server later),
 * nothing outside `/api/`, and no non-canonical syntax the router would fold differently from permission rules.
 */
export function path(raw: string) {
  const rest = raw.slice("openmi://".length)
  const rawPath = rest.split(/[?#]/, 1)[0]!
  // Parse under `http:` so normalization matches the `Request` sent to the server: `openmi:` is non-special in
  // WHATWG URL and keeps `\` literal, while `http:` turns `\` into `/` and collapses `..`. Reject `\` and `;` in the
  // path (not the query, which may hold Windows paths; the router splits query strings on `;`), and prepend `origin` so
  // `openmi:////...` cannot supply a host.
  const parsed = raw.startsWith("openmi:///") && !/[\\;]/.test(rawPath) ? URL.parse(`${origin}${rest}`) : null
  const invalid = () =>
    new TypeError(`Invalid openmi URI "${raw}": use openmi:///api/..., for example "openmi:///api/session".`)
  if (
    !parsed ||
    parsed.origin !== origin ||
    !parsed.pathname.startsWith("/api/") ||
    parsed.pathname.includes("//") ||
    parsed.pathname.endsWith("/") ||
    encodedUnreserved.test(parsed.pathname)
  )
    return Effect.fail(invalid())
  if (!parsed.pathname.includes("%")) return Effect.succeed(`${parsed.pathname}${parsed.search}`)
  return Effect.try({
    try: () => {
      decodeURIComponent(parsed.pathname)
      const pathname = parsed.pathname.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => {
        const upper = hex.toUpperCase()
        return safePathSubDelims.has(upper) ? String.fromCharCode(Number.parseInt(upper, 16)) : `%${upper}`
      })
      return `${pathname}${parsed.search}`
    },
    catch: invalid,
  })
}
