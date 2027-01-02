<p align="center">
  <a href="https://www.openmi.space">
    <img src="https://www.openmi.space/logo.svg" alt="Openmi logo" width="96">
  </a>
</p>
<h1 align="center">Openmi CLI  - NOT RELEASED YET</h1>
<p align="center"><strong>Openmi — Making for everyone.</strong> Your AI coding agent in the terminal, powered by Openmi Cloud.</p>

---

## Install

```bash
# npm (macOS, Linux, Windows)
npm install -g @minetallestmc/openmi

# curl (macOS, Linux)
curl -fsSL https://raw.githubusercontent.com/LOWENDLAGANI/Openmi-cli/main/install | bash

# PowerShell (Windows)
irm https://raw.githubusercontent.com/LOWENDLAGANI/Openmi-cli/main/install.ps1 | iex
```

Archives for macOS, Linux, and Windows are also attached to [GitHub Releases](https://github.com/LOWENDLAGANI/Openmi-cli/releases).

## Quickstart

```bash
# Sign in with Openmi Cloud (2M free starter tokens, no card required)
openmi login

# Start coding in the current directory
openmi
```

Prefer one-shot, scriptable runs?

```bash
openmi run "add pagination to the users endpoint and run the tests"
```

## What you get

- **Openmi Cloud models**: `openmi-default` and the live model catalog are available as soon as you sign in. Your plan,
  credit balance, and pass quota are shown via `openmi credits` / `/credits` and `openmi whoami`.
- **Bring Your Own Keys (0 token cost)**: add OpenAI, Anthropic, Gemini, Groq, OpenRouter, DeepSeek and other keys at
  [openmi.space/provider](https://www.openmi.space/provider). They sync automatically and appear in `/models` as your
  personal `byok:*` models.
- **Web search**: the `web_search` tool uses Openmi Cloud's search proxy when you are signed in, with other search
  providers still selectable in config.
- **Instructions, skills, hooks & Claude Code compatibility**:
  - Project and global instruction precedence: `OPENMI.md` → `CLAUDE.md` → `AGENTS.md`.
  - Manage skills from the CLI (`openmi skills list|install|remove`) or inside the TUI (`/skills`, `/skills install`, `/skills remove`, `/skills reload`).
  - Import an existing Claude Code setup (`.claude/commands`, `.claude/skills`, `.claude/agents`, `.claude/settings.json`, `.mcp.json`) into `.openmi/` with `openmi import-claude [--dry-run] [--force]`.
  - Reads `.openmi/settings.json` (permissions and lifecycle shell hooks such as `PreToolUse`, `PostToolUse`, `PermissionRequest`, `UserPromptSubmit`, `PreCompact`, `Stop`, `SubagentStop`, `SessionStart`, `SessionEnd`, `Notification`) and `.openmi/mcp.json` / `.mcp.json` / `~/.claude/.mcp.json`.
- **Interactive TUI commands**: `/model` (`/models`), `/plan`, `/permissions`, `/context`, `/rewind`, `/compact`, `/doctor`, `/credits`, `/mcp` (`/mcp add`), `/skills`, `/agents`, `/diff`, `/stats`, `/settings`, and more.
- **HTTP API and plugins**: run `openmi serve` or `openmi api` to automate the local server; plugins can add tools,
  commands and TUI extensions.

## Configuration

- Config files: `openmi.json` / `openmi.jsonc` (project or global), plus `.openmi/settings.json` and `.openmi/mcp.json` / `.mcp.json`.
- Project state: `.openmi/` (skills, commands, agents, plugins, settings, MCP configuration).
- Global state: `~/.config/openmi`, `~/.local/share/openmi`, `~/.cache/openmi`, `~/.local/state/openmi`.
- Environment variables use the `OPENMI_` prefix, e.g. `OPENMI_API_URL`, `OPENMI_SUPABASE_ANON_KEY`,
  `OPENMI_CONFIG_DIR` and `OPENMI_CREDENTIALS_FILE`.

Run `openmi debug paths` to print the exact directories in use.

## The Openmi ecosystem

| Surface | Repository | Description |
| --- | --- | --- |
| **Android App** | [`LOWENDLAGANI/Openmi-Android`](https://github.com/LOWENDLAGANI/Openmi-Android) | Native Android coding agent with embedded Linux shell. |
| **Desktop App** | [`LOWENDLAGANI/Openmi-Desktop`](https://github.com/LOWENDLAGANI/Openmi-Desktop) | Windows desktop coding studio. |
| **Terminal CLI** | [`LOWENDLAGANI/Openmi-cli`](https://github.com/LOWENDLAGANI/Openmi-cli) | This repository: the Openmi CLI and TUI. |
| **Website & Docs** | [openmi.space](https://www.openmi.space) · [docs](https://www.openmi.space/docs) | Downloads, docs, changelog, status and account dashboard. |

## Development

```bash
bun install
bun run dev            # run the CLI/TUI from source
bun run check          # lint + typecheck
bun run --cwd packages/cli build -- --single --skip-web-ui
```

More details for contributors live in [`AGENTS.md`](./AGENTS.md).

## License

MIT — see [LICENSE](./LICENSE). This codebase is derived from the open source OpenCode project; the original MIT
copyright notice is preserved in the license file.
