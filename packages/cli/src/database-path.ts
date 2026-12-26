import path from "node:path"
import { OPENMI_CHANNEL } from "./version"

export function databasePath(data: string) {
  const filename =
    process.env.OPENMI_DB ??
    (["latest", "dev", "beta", "next", "prod"].includes(OPENMI_CHANNEL) ||
    process.env.OPENMI_DISABLE_CHANNEL_DB === "1" ||
    process.env.OPENMI_DISABLE_CHANNEL_DB === "true"
      ? "openmi.db"
      : `openmi-${OPENMI_CHANNEL.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
  return filename === ":memory:" ? filename : path.resolve(data, filename)
}
