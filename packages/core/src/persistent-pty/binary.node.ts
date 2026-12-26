export const available = true

export async function resolveBinary() {
  return process.env.OPENMI_PTY_BIN || "openmi-pty"
}
