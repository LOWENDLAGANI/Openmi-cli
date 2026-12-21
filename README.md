# Openmi CLI

**Fast Rust AI coding agent for your terminal — companion to [Openmi Android](https://github.com/LOWENDLAGANI/Openmi-Android) and [Openmi Desktop](https://github.com/LOWENDLAGANI/Openmi-Desktop).**

> **Openmi — Making for everyone** · your AI coding agent, on your phone, terminal, and desktop.
>
> **Open Source Notice:** The client apps (`Openmi-Android`, `Openmi-Desktop`, `Openmi-cli`) are open source under the **MIT License**. The hosted Openmi Cloud backend is not open source.

```text
╭─ Openmi v0.3.27 · openmi-default · api-server ────────── 2M free tokens ╮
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

### npm (macOS, Linux, Windows, Termux)
```bash
npm install -g @minetallestmc/openmi
```

### curl (macOS / Linux)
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

### Option A — Use your own API key (BYOK, no account required)
```bash
export OPENAI_API_KEY="sk-..."
# or ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY
openmi
```

### Option B — Start free with Openmi Cloud (2M tokens, no card)
```bash
openmi login
openmi
```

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