export * as ServiceAutostart from "./service-autostart"

import { Global } from "@opencode/util/global"
import { Effect, FileSystem } from "effect"
import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"
import { selfCommand } from "../util/process"

const execFileAsync = promisify(execFile)

const LINUX_UNIT_NAME = "openmi.service"
const MACOS_LABEL = "app.openmi.service"
const WINDOWS_TASK_NAME = "OpenmiService"

export type InstallResult = {
  readonly platform: NodeJS.Platform
  readonly target: string
  readonly active: boolean
  readonly note?: string
}

export type UninstallResult = {
  readonly platform: NodeJS.Platform
  readonly target: string
  readonly removed: boolean
}

export function renderSystemdUnit(command: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) {
  const execStart = command.map(quoteSystemdArg).join(" ")
  const envLines = Object.entries(env ?? {}).map(
    ([key, value]) => `Environment=${quoteSystemdArg(`${key}=${value}`)}`,
  )
  return [
    "[Unit]",
    "Description=Openmi background server",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=3",
    ...envLines,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n")
}

export function renderLaunchdPlist(
  command: ReadonlyArray<string>,
  logPath: string,
  env?: Readonly<Record<string, string>>,
) {
  const args = command.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n")
  const envEntries = Object.entries(env ?? {})
  const envBlock =
    envEntries.length === 0
      ? []
      : [
          "  <key>EnvironmentVariables</key>",
          "  <dict>",
          ...envEntries.flatMap(([key, value]) => [
            `    <key>${escapeXml(key)}</key>`,
            `    <string>${escapeXml(value)}</string>`,
          ]),
          "  </dict>",
        ]
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${MACOS_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    args,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    ...envBlock,
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
}

export function renderWindowsVbs(command: ReadonlyArray<string>) {
  const cmdLine = command.map(quoteWindowsArg).join(" ")
  const escaped = cmdLine.replace(/"/g, '""')
  return [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run "${escaped}", 0, False`,
    "",
  ].join("\r\n")
}

export const install = Effect.fn("cli.service-autostart.install")(function* (input?: {
  readonly env?: Readonly<Record<string, string>>
}) {
  const global = yield* Global.Service
  const fs = yield* FileSystem.FileSystem
  const command = [...selfCommand(), "serve", "--service"]

  if (process.platform === "linux") {
    const unitPath = path.join(global.home, ".config", "systemd", "user", LINUX_UNIT_NAME)
    yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true })
    yield* fs.writeFileString(unitPath, renderSystemdUnit(command, input?.env), { mode: 0o644 })
    const reloaded = yield* runQuiet("systemctl", ["--user", "daemon-reload"])
    const enabled = reloaded ? yield* runQuiet("systemctl", ["--user", "enable", "--now", LINUX_UNIT_NAME]) : false
    return {
      platform: "linux",
      target: unitPath,
      active: enabled,
      note: enabled
        ? "Enabled systemd user service. For boot-before-login, run `loginctl enable-linger $USER`."
        : "Wrote systemd user unit, but `systemctl --user` is not active in this session. Enable it on your desktop/login shell with `systemctl --user enable --now openmi.service`.",
    } satisfies InstallResult
  }

  if (process.platform === "darwin") {
    const plistPath = path.join(global.home, "Library", "LaunchAgents", `${MACOS_LABEL}.plist`)
    const logPath = path.join(global.home, "Library", "Logs", "openmi-service.log")
    yield* fs.makeDirectory(path.dirname(plistPath), { recursive: true })
    yield* fs.makeDirectory(path.dirname(logPath), { recursive: true })
    yield* fs.writeFileString(plistPath, renderLaunchdPlist(command, logPath, input?.env), { mode: 0o644 })
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined
    const domain = uid === undefined ? undefined : `gui/${uid}`
    if (domain) yield* runQuiet("launchctl", ["bootout", domain, plistPath])
    const loaded = domain
      ? (yield* runQuiet("launchctl", ["bootstrap", domain, plistPath])) ||
        (yield* runQuiet("launchctl", ["load", "-w", plistPath]))
      : yield* runQuiet("launchctl", ["load", "-w", plistPath])
    return {
      platform: "darwin",
      target: plistPath,
      active: loaded,
      note: loaded
        ? "Loaded LaunchAgent; Openmi background server will start automatically on login."
        : `Wrote LaunchAgent plist at ${plistPath}. Run \`launchctl load -w "${plistPath}"\` to activate.`,
    } satisfies InstallResult
  }

  if (process.platform === "win32") {
    const taskCommand = command.map(quoteWindowsArg).join(" ")
    const created = yield* runQuiet("schtasks", [
      "/Create",
      "/F",
      "/SC",
      "ONLOGON",
      "/TN",
      WINDOWS_TASK_NAME,
      "/TR",
      taskCommand,
    ])
    if (created) {
      return {
        platform: "win32",
        target: `Scheduled Task: ${WINDOWS_TASK_NAME}`,
        active: true,
        note: "Registered Windows Scheduled Task; Openmi background server will start automatically at logon.",
      } satisfies InstallResult
    }
    const appData = process.env.APPDATA ?? path.join(global.home, "AppData", "Roaming")
    const vbsPath = path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "OpenmiService.vbs")
    yield* fs.makeDirectory(path.dirname(vbsPath), { recursive: true })
    yield* fs.writeFileString(vbsPath, renderWindowsVbs(command))
    return {
      platform: "win32",
      target: vbsPath,
      active: true,
      note: "Added startup launcher in Windows Startup folder; Openmi background server will start automatically at logon.",
    } satisfies InstallResult
  }

  return yield* Effect.fail(new Error(`Automatic startup is not supported on platform: ${process.platform}`))
})

export const uninstall = Effect.fn("cli.service-autostart.uninstall")(function* () {
  const global = yield* Global.Service
  const fs = yield* FileSystem.FileSystem

  if (process.platform === "linux") {
    const unitPath = path.join(global.home, ".config", "systemd", "user", LINUX_UNIT_NAME)
    yield* runQuiet("systemctl", ["--user", "disable", "--now", LINUX_UNIT_NAME])
    const existed = yield* fs.exists(unitPath)
    if (existed) yield* fs.remove(unitPath)
    yield* runQuiet("systemctl", ["--user", "daemon-reload"])
    return { platform: "linux", target: unitPath, removed: existed } satisfies UninstallResult
  }

  if (process.platform === "darwin") {
    const plistPath = path.join(global.home, "Library", "LaunchAgents", `${MACOS_LABEL}.plist`)
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined
    if (uid !== undefined) yield* runQuiet("launchctl", ["bootout", `gui/${uid}`, plistPath])
    yield* runQuiet("launchctl", ["unload", "-w", plistPath])
    const existed = yield* fs.exists(plistPath)
    if (existed) yield* fs.remove(plistPath)
    return { platform: "darwin", target: plistPath, removed: existed } satisfies UninstallResult
  }

  if (process.platform === "win32") {
    const deletedTask = yield* runQuiet("schtasks", ["/Delete", "/F", "/TN", WINDOWS_TASK_NAME])
    const appData = process.env.APPDATA ?? path.join(global.home, "AppData", "Roaming")
    const vbsPath = path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "OpenmiService.vbs")
    const existedVbs = yield* fs.exists(vbsPath)
    if (existedVbs) yield* fs.remove(vbsPath)
    return {
      platform: "win32",
      target: existedVbs ? vbsPath : `Scheduled Task: ${WINDOWS_TASK_NAME}`,
      removed: deletedTask || existedVbs,
    } satisfies UninstallResult
  }

  return yield* Effect.fail(new Error(`Automatic startup is not supported on platform: ${process.platform}`))
})

function runQuiet(file: string, args: ReadonlyArray<string>) {
  return Effect.tryPromise(() => execFileAsync(file, [...args])).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  )
}

function quoteSystemdArg(value: string) {
  if (!/[\s"'\\]/.test(value)) return value
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

function quoteWindowsArg(value: string) {
  if (!/[\s"]/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}

function escapeXml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}
