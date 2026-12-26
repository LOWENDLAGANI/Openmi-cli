import { Option, Schema } from "effect"

declare const OPENMI_VERSION: string
declare const OPENMI_CHANNEL: string
declare const OPENMI_ARTIFACT: string
declare const OPENMI_RELEASE_HIGHLIGHTS: string

const version = typeof OPENMI_VERSION === "string" ? OPENMI_VERSION : "local"
const channel = typeof OPENMI_CHANNEL === "string" ? OPENMI_CHANNEL : "local"
const artifact = typeof OPENMI_ARTIFACT === "string" ? OPENMI_ARTIFACT : "cli"
// Stable release builds embed the release notes' Highlights; every other build has none.
const highlights =
  typeof OPENMI_RELEASE_HIGHLIGHTS === "string"
    ? Option.getOrElse(
        Schema.decodeUnknownOption(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ title: Schema.String, body: Schema.String }))),
        )(OPENMI_RELEASE_HIGHLIGHTS),
        () => [],
      )
    : []

export {
  version as OPENMI_VERSION,
  channel as OPENMI_CHANNEL,
  artifact as OPENMI_ARTIFACT,
  highlights as OPENMI_HIGHLIGHTS,
}
export const OPENMI_LOCAL = channel === "local"
