# Openmi CLI

**Fast Rust AI coding agent for your terminal — companion to [Openmi Android](https://github.com/LOWENDLAGANI/Openmi-Android) and [Openmi Desktop](https://github.com/LOWENDLAGANI/Openmi-Desktop).**

> **Openmi — Making for everyone** · your AI coding agent, on your phone, terminal, and desktop.
>
> **Open Source Notice:** This repository (`Openmi-cli`) is open source under the **MIT License**, including the Rust CLI/TUI client and the Supabase Edge Functions & migrations in `supabase/`.

```text
╭─ Openmi v0.3.28 · openmi-default · api-server ────────── 2M free tokens ╮
│ > Add rate limiting to @src/routes/auth.ts and run tests                 │
│ ✓ read_file   src/routes/auth.ts (118 lines)                             │
│ ✓ edit_file   src/routes/auth.ts (+14 / -2) · checkpoint #4 saved        │
│ ✓ run_command npm test -- auth.spec.ts (6 passed in 0.8s)                │
│                                                                          │
│ Added a 10 req/min limiter to POST /login. Run /diff or /undo anytime.   │
╰─ Enter send · Shift+Tab permission mode · /plan /diff /undo /model ──────╯
```

---

## Install

### npm (macOS Apple Silicon, Linux x64/arm64, Windows x64)
```bash
npm install -g @minetallestmc/openmi
```

### curl (macOS Apple Silicon / Linux / Termux on Android aarch64)
```bash
curl -fsSL https://raw.githubusercontent.com/LOWENDLAGANI/Openmi-cli/main/install.sh | sh
```

### PowerShell (Windows)
```powershell
irm https://raw.githubusercontent.com/LOWENDLAGANI/Openmi-cli/main/install.ps1 | iex
```

### Cargo (Build from source)
```bash
cargo install --git https://github.com/LOWENDLAGANI/Openmi-cli.git openmi-cli
```

---

## Quickstart (2 Minutes)

### 1. Sign in with Openmi Cloud (2M free starter tokens, no card)
```bash
openmi login
openmi
```

### 2. Optional — Bring Your Own Key (BYOK, 0× Openmi token cost)
Sign in with `openmi login`, then configure your own provider API keys (OpenAI, Gemini, Groq, OpenRouter, DeepSeek, Mistral, Cerebras, SambaNova, or custom OpenAI-compatible endpoints) at **[openmi.space/provider](https://www.openmi.space/provider)**. Keys are encrypted at rest and synced automatically across CLI, Android, Desktop, and Web — select them anytime via `/model`.

### Plans & Quota
- **Starter (Free):** RM 0 — 2M non-expiring starter tokens
- **15-Day Pass (`pass-15`):** RM 14.99 — 25M token bundle (15 days)
- **30-Day Pass (`pass-30`):** RM 29 — 50M token bundle (30 days)
- **Ultra (`ultra-30`):** RM 89 — 200M token bundle (30 days)
- **PAYG Top-Up (`wallet-topup`):** RM 1 = 250K non-expiring tokens
- **BYOK:** RM 0 — 0× Openmi token fee (billed directly by your provider)

---

## Why Use Openmi CLI?

- **Exact-Byte `/diff` & `/undo`:** Every edit is snapshotted before writing to disk, so you can roll back cleanly.
- **`PathGuard` Sandboxing:** Confines file edits to your project root; toggle `read-only`, `ask`, and `trusted` with `Shift+Tab`.
- **Headless CI Mode:** Run `openmi run "fix compiler warnings" --json --yes` for structured JSONL output and deterministic exit codes.
- **Zero Ads:** Clean terminal UI with shared `OPENMI.md` / `AGENTS.md` project rules across Android, Desktop, and CLI.

---

## The Openmi Ecosystem

| Surface | Repository / Link | License | Description |
|---|---|---|---|
| **Android App** | [`LOWENDLAGANI/Openmi-Android`](https://github.com/LOWENDLAGANI/Openmi-Android) | MIT | Native Kotlin Android coding agent with embedded Linux shell. |
| **Desktop App (Windows)** | [`LOWENDLAGANI/Openmi-Desktop`](https://github.com/LOWENDLAGANI/Openmi-Desktop) | MIT | Native Tauri v2 coding studio for Windows 10/11. |
| **Terminal CLI / TUI** *(this repo)* | [`LOWENDLAGANI/Openmi-cli`](https://github.com/LOWENDLAGANI/Openmi-cli) | MIT | Fast Rust TUI & headless CI coding agent. |
| **Web Sandbox & Docs** | [openmi.space/try](https://www.openmi.space/try) & [openmi.space/docs](https://www.openmi.space/docs) | GPL-3.0 | Try in browser with no signup, downloads, changelog, and live status. |

---

## Feedback & Support

Questions, bugs, or feedback? Email **support@openmi.space** or open a [GitHub Issue](https://github.com/LOWENDLAGANI/Openmi-cli/issues).

## Development

```bash
cargo check
cargo test
```

## License

MIT — see [LICENSE](./LICENSE).