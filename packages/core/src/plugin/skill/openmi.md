# Openmi

Openmi is an AI coding agent for the terminal. This skill is a short index of the concepts you need to answer
questions about Openmi itself. Public documentation lives at <https://www.openmi.space/docs>.

## Account and models

- `openmi login` signs in to Openmi Cloud with a browser device code; `openmi logout` and `openmi whoami` manage
  the saved session. Tokens live in `~/.config/openmi/credentials.json` (owner-only permissions).
- `openmi credits` prints the current plan, credit balance, pass quota, starter quota and upgrade link.
- All models are served by Openmi Cloud. `openmi models` lists them, including personal BYOK models configured at
  <https://www.openmi.space/provider>. The default model is `openmi/openmi-default`.
- Inference goes through Openmi Cloud's `/functions/v1/chat` proxy, which meters credits per turn. Out-of-credit
  errors link to <https://www.openmi.space/pay>.

## Configuration

- Project and global configuration lives in `openmi.json` or `openmi.jsonc`.
- Project-private state lives in `.openmi/` (plugins, skills, commands, agents, hooks and MCP configuration).
- Global paths follow XDG on Unix: `~/.config/openmi` (config), `~/.local/share/openmi` (data),
  `~/.cache/openmi` (cache), `~/.local/state/openmi` (state). `openmi debug paths` prints them.
- Environment variables use the `OPENMI_` prefix (for example `OPENMI_CONFIG_DIR`, `OPENMI_API_URL`,
  `OPENMI_SUPABASE_ANON_KEY`, `OPENMI_CREDENTIALS_FILE`).
- `OPENMI.md`, `CLAUDE.md` and `AGENTS.md` at the repository root provide project instructions.

## CLI

- `openmi` opens the interactive TUI; `openmi -c` continues the last session and `openmi -s <id>` resumes a session.
- `openmi run "<prompt>"` sends one message non-interactively; `openmi mini` opens the minimal interface.
- `openmi mcp add|list|auth|logout` manages MCP servers.
- `openmi service start|stop|status|restart` manages the background server; `openmi serve` runs it in the foreground.
- `openmi upgrade` updates the npm package or the installer-managed binary.
- `openmi debug config|paths|agents` helps troubleshoot configuration.

## TUI

- Slash commands include `/models`, `/agents`, `/usage`, `/credits`, `/mcp`, `/diff`, `/undo`, `/redo`, `/export`,
  `/sessions`, `/compact`, `/themes`, `/status`, `/help`.
- `Shift+Tab` cycles permission modes; `Tab` switches agents; `Ctrl+P` opens the command palette.

## API and plugins

- The local server exposes an HTTP API, and the `openmi api` command calls it from the terminal.
- Plugins can add tools, providers, commands, agents and TUI extensions. See the `openmi` API skill files for the
  server endpoints available through `openmi://` fetch.
- For anything not covered here, direct users to <https://www.openmi.space/docs>.
