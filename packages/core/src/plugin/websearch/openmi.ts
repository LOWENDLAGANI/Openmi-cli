export * as WebSearchOpenmi from "./openmi.js"

import { Effect } from "effect"
import { define } from "@opencode/plugin/effect/plugin"
import { OpenmiCloud } from "@opencode/util/openmi-cloud"
import { WebSearchMcp } from "./mcp.js"

/**
 * Web search backed by Openmi Cloud's authenticated `/functions/v1/search` proxy.
 *
 * The provider is always listed and becomes the default; using it requires `openmi login`.
 */
export const Plugin = define({
  id: "openmi.websearch.openmi",
  effect: Effect.fn("WebSearch.openmi")(function* (ctx) {
    yield* ctx.websearch.transform((editor) => {
      editor.add({
        id: "openmi",
        name: "Openmi",
        execute: (input) =>
          Effect.tryPromise({
            try: () => {
              void OpenmiCloud.trackFeature("websearch")
              return OpenmiCloud.searchWeb({ query: input.query })
            },
            catch: (cause) => cause,
          }).pipe(
            Effect.mapError((cause) => {
              if (cause instanceof OpenmiCloud.CloudError) {
                return new WebSearchMcp.ToolError({ message: cause.message })
              }
              return cause
            }),
            Effect.map((results) =>
              results.map((result) => {
                const published = result.published ? Date.parse(result.published) : Number.NaN
                return {
                  url: result.url,
                  title: result.title,
                  ...(result.snippet ? { content: result.snippet } : {}),
                  time: Number.isFinite(published) ? { published } : {},
                }
              }),
            ),
          ),
      })
      if (editor.default.get() === undefined) editor.default.set("openmi")
    })
  }),
})
