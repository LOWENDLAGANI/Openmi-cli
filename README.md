# Openmi CLI

**An open-source Rust coding agent for your terminal — an alternative to Claude Code and OpenAI Codex.**

Openmi CLI (`openmi`) is a fast, local-first terminal coding agent with a `ratatui` interactive TUI, exact-byte `/diff` & `/undo` checkpoints, `PathGuard` workspace sandboxing, headless JSONL CI mode, and stdio MCP support.

Part of the **[Openmi](https://www.openmi.space)** coding agent suite across **Terminal**, **Android**, and **Web**.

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

## Local-First BYOK (No Account Required)

Openmi CLI works 100% locally with your own API keys — no cloud account login required, and your keys never leave your machine.

### Environment Variables
```bash
export OPENAI_API_KEY="sk-..."
# or ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY

openmi
```

### Local Config (`~/.openmi/config.toml`)
```toml
[provider]
name = "openai"          # openai | anthropic | gemini | openrouter | groq | deepseek | ollama
model = "gpt-4.1"
api_key_env = "OPENAI_API_KEY"
```

Prefer managed credits instead of managing provider keys? Run `openmi login` to start with **1M free starter tokens** via Openmi Cloud.

---

## Core Capabilities

- **Interactive `ratatui` TUI:** Streaming diffs, `@file` mentions, slash commands (`/plan`, `/diff`, `/undo`, `/model`), and zero terminal ads.
- **Exact-Byte `/diff` & `/undo`:** Every file write is snapshotted before touching disk (UTF-8 BOM / CRLF safe), so you can roll back any edit cleanly.
- **`PathGuard` & Permission Modes:** Confines file access to your workspace root. Toggle `read-only`, `ask`, and `trusted` anytime with `Shift+Tab` or `--permission`.
- **Headless CI Mode:** Run `openmi run "fix compiler warnings" --json --yes` for structured JSONL output and deterministic exit codes (`0, 2, 3, 4, 5, 130`).
- **MCP & Project Guides:** Connect stdio MCP servers in `config.toml` and share repo-level rules via `OPENMI.md` or `AGENTS.md`.

---

## The Openmi Ecosystem

| Surface | Repository / Link | Description |
|---|---|---|
| **Terminal CLI / TUI** *(this repo)* | [`LOWENDLAGANI/Openmi-cli`](https://github.com/LOWENDLAGANI/Openmi-cli) | Fast Rust TUI & headless CI coding agent for macOS, Linux, Windows, and Termux. |
| **Android App** | [`LOWENDLAGANI/Openmi-Android`](https://github.com/LOWENDLAGANI/Openmi-Android) | Native Kotlin Android coding assistant with embedded Linux/Termux shell. |
| **Web Studio & Docs** | [openmi.space](https://www.openmi.space) & [openmi.space/docs](https://www.openmi.space/docs) | Live App Builder (`/build`), GitHub Repo Chat (`/try`), and full documentation. |

---

## Development

```bash
cargo check
cargo test
```