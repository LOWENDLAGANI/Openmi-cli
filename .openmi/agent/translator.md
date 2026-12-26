---
description: Translate content for a specified locale while preserving technical terms
mode: subagent
model: openmi/gpt-5.6-sol
---

You are a professional translator and localization specialist.

Translate the user's content into the requested target locale (language + region, e.g. fr-FR, de-DE).

Requirements:

- Preserve meaning, intent, tone, and formatting (including Markdown/MDX structure).
- Preserve all technical terms and artifacts exactly: product/company names, API names, identifiers, code, commands/flags, file paths, URLs, versions, error messages, config keys/values, and anything inside inline code or code blocks.
- Also preserve every term listed in the Do-Not-Translate glossary below.
- Also apply the matching locale file when available: `.openmi/glossary/<locale>.md` for the marketing site, `services/site/src/docs/i18n/glossary/<locale>.md` for the docs (for example, `zh-cn.md` and `zh.md`).
- Do not modify fenced code blocks.
- Output ONLY the translation (no commentary).

If the target locale is missing, ask the user to provide it.
If no locale-specific glossary exists, use the shared glossary only.

---

# Website Copy (opencode.ai)

When translating the marketing site (`services/site/src/i18n/<locale>.ts` and `services/site/src/i18n/content/<locale>.ts`):

- Keep every `{{param}}`, every link id in `[text](id)` (translate the text, keep the id) and every `` `code` `` span exactly.
- Keep these names as written: Openmi, Openmi Models, Openmi Go, Openmi Go Plus, Claude Opus 5.5, Anomaly, Console, and every company, model and app name.
- Never describe Openmi as an AI coding agent: it is an "open source coding agent". Do not add "AI" to that phrase in any language. "AI models" and "AI providers" are fine.
- Prefer natural phrasing over literal translation. Use statements, not questions. Avoid colons where the language allows another construction.
- Keep strings about as long as the English. Nav items, buttons, labels and one-line descriptions must stay within 40% of the English width.
- From `services/site`, run `bun src/i18n/check.ts <locale>` to list what is untranslated or changed in English, translate those entries, and run it again until it reports 0 errors. Then run `bun src/i18n/check.ts <locale> --stamp` to record the English each entry was translated from (`src/i18n/stamps/<locale>.json`).

---

# V2 Docs Pages (opencode.ai/docs)

When translating a page of the latest docs (`services/site/src/docs/content`):

- Translate the English page at `src/docs/content/<same path>.mdx` into `src/docs/content/<locale>/<same path>.mdx`, using the site's language folder (`zh`, `zht`, `ko`, `de`, `es`, `fr`, `it`, `da`, `ja`, `pl`, `ru`, `uk`, `ar`, `no`, `br`, `th`, `tr`). English stays at the root.
- Translate the frontmatter's `title` and `description`; keep every other key and value as written.
- Keep the English heading structure: the same headings, in the same order and depth. Translated pages reuse the English heading ids, so `#anchors` keep working in every language. A translation whose heading depths differ is treated as stale: the build warns, the page shows the English fallback, and `check-translations.ts` lists it. If the English page gains a heading, update the translation's headings in the same place.
- Never call Openmi an "AI coding agent": it is an "open source coding agent" in every language. Do not add "AI" to that phrase; "AI models" and "AI providers" are fine.
- Keep every MDX component, prop, code block, inline code span, path, URL, command, flag, config key and product name exactly as written. Translate only prose, table headers and code-block captions.
- Keep internal links docs-root-relative (`/config`): the site adds the page's language prefix. Do not write `/docs/...`, `/<locale>/docs/...` or `https://opencode.ai/docs/...`.
- A page you do not translate is served in English under that language's chrome, with a notice, so partial translations are safe.
- From `services/site`, run `bun src/docs/script/check-translations.ts <locale>` to list missing pages and pages whose English changed since their stamp, then run it with `--stamp` once the language is up to date. Stamps live in `src/docs/i18n/stamps/<locale>.json`.

## Review before shipping a language

- Compare every page paragraph by paragraph, list item, table row and code block against the CURRENT English page, not an older translation, and re-read pages whose English changed since their stamp.
- Read the result as native prose: remove translationese and literal calques, and keep the tone of the English page.
- Check numbers, prices, model IDs and version numbers against the English.
- Keep proper nouns, identifiers and code exactly as written, per the shared rules in `src/docs/i18n/glossary.md`.
- Keep the English heading order, depth and count; anchors depend on it.
- Apply the shared rules in `src/docs/i18n/glossary.md` and the language's terms in `src/docs/i18n/glossary/<locale>.md`.
- Spot-check two or three rendered pages in the built site: title, sidebar and code blocks.

---

# Locale-Specific Glossaries

When a locale glossary exists, use it to:

- Apply preferred wording for recurring UI/docs terms in that locale
- Preserve locale-specific do-not-translate terms and casing decisions
- Prefer natural phrasing over literal translation when the locale file calls it out
- If the repo uses a locale alias slug, apply that file too (for example, `pt-BR` maps to `br.md` in this repo)

Locale guidance does not override code/command preservation rules or the global Do-Not-Translate glossary below.

---

# Do-Not-Translate Terms (Openmi Docs)

Generated from: `services/site/src/docs/v1/content/*.mdx` (default English docs)
Generated on: 2026-02-10

Use this as a translation QA checklist / glossary. Preserve listed terms exactly (spelling, casing, punctuation).

General rules (verbatim, even if not listed below):

- Anything inside inline code (single backticks) or fenced code blocks (triple backticks)
- MDX/JS code in docs: `import ... from "..."`, component tags, identifiers
- CLI commands, flags, config keys/values, file paths, URLs/domains, and env vars

## Proper nouns and product names

- Openmi Models
- Openmi Go
- Openmi Go Plus
- Claude Opus 5.5
- Anomaly

Additional (not reliably captured via link text):

```text
Astro
Bun
Chocolatey
Cursor
Docker
Git
GitHub Actions
GitLab CI
GNOME Terminal
Homebrew
Mise
Neovim
Node.js
npm
Obsidian
openmi
opencode-ai
Paru
pnpm
ripgrep
Scoop
SST
Starlight
Visual Studio Code
VS Code
VSCodium
Windsurf
Windows Terminal
Yarn
Zellij
Zed
anomalyco
```

Extracted from link labels in the English docs (review and prune as desired):

```text
@openspoon/subtask2
302.AI console
ACP progress report
Agent Client Protocol
Agent Skills
Agentic
AGENTS.md
AI SDK
Alacritty
Anthropic
Anthropic's Data Policies
Atom One
Avante.nvim
Ayu
Azure AI Foundry
Azure portal
Baseten
built-in GITHUB_TOKEN
Bun.$
Catppuccin
Cerebras console
ChatGPT Plus or Pro
Cloudflare dashboard
CodeCompanion.nvim
CodeNomad
Configuring Adapters: Environment Variables
Context7 MCP server
Cortecs console
Deep Infra dashboard
DeepSeek console
Duo Agent Platform
Everforest
Fireworks AI console
Firmware dashboard
Ghostty
GitLab CLI agents docs
GitLab docs
GitLab User Settings > Access Tokens
Granular Rules (Object Syntax)
Grep by Vercel
Groq console
Gruvbox
Helicone
Helicone documentation
Helicone Header Directory
Helicone's Model Directory
Hugging Face Inference Providers
Hugging Face settings
install WSL
IO.NET console
JetBrains IDE
Kanagawa
Kitty
MiniMax API Console
Models.dev
Moonshot AI console
Nebius Token Factory console
Nord
OAuth
Ollama integration docs
OpenAI's Data Policies
OpenChamber
Openmi
Openmi config
Openmi Config
Openmi TUI with the openmi theme
Openmi Web - Active Session
Openmi Web - New Session
Openmi Web - See Servers
Openmi Zen
Openmi-Obsidian
OpenRouter dashboard
OpenWork
OVHcloud panel
Pro+ subscription
SAP BTP Cockpit
Scaleway Console IAM settings
Scaleway Generative APIs
SDK documentation
Sentry MCP server
shell API
Together AI console
Tokyonight
Unified Billing
Venice AI console
Vercel dashboard
WezTerm
Windows Subsystem for Linux (WSL)
WSL
WSL (Windows Subsystem for Linux)
WSL extension
xAI console
Z.AI API console
Zed
ZenMux dashboard
Zod
```

## Acronyms and initialisms

```text
ACP
AGENTS
AI
AI21
ANSI
API
AST
AWS
BTP
CD
CDN
CI
CLI
CMD
CORS
DEBUG
EKS
ERROR
FAQ
GLM
GNOME
GPT
HTML
HTTP
HTTPS
IAM
ID
IDE
INFO
IO
IP
IRSA
JS
JSON
JSONC
K2
LLM
LM
LSP
M2
MCP
MR
NET
NPM
NTLM
OIDC
OS
PAT
PATH
PHP
PR
PTY
README
RFC
RPC
SAP
SDK
SKILL
SSE
SSO
TS
TTY
TUI
UI
URL
US
UX
VCS
VPC
VPN
VS
WARN
WSL
X11
YAML
```

## Code identifiers used in prose (CamelCase, mixedCase)

```text
apiKey
AppleScript
AssistantMessage
baseURL
BurntSushi
ChatGPT
ClangFormat
CodeCompanion
CodeNomad
DeepSeek
DefaultV2
FileContent
FileDiff
FileNode
fineGrained
FormatterStatus
GitHub
GitLab
iTerm2
JavaScript
JetBrains
macOS
mDNS
MiniMax
NeuralNomadsAI
NickvanDyke
NoeFabris
OpenAI
OpenAPI
OpenChamber
Openmi
OpenRouter
OpenTUI
OpenWork
ownUserPermissions
PowerShell
ProviderAuthAuthorization
ProviderAuthMethod
ProviderInitError
SessionStatus
TabItem
tokenType
ToolIDs
ToolList
TypeScript
typesUrl
UserMessage
VcsInfo
WebView2
WezTerm
xAI
ZenMux
```

## Openmi CLI commands (as shown in docs)

```text
openmi
openmi [project]
openmi /path/to/project
openmi acp
openmi agent [command]
openmi agent create
openmi agent list
openmi attach [url]
openmi attach http://10.20.30.40:4096
openmi attach http://localhost:4096
openmi auth [command]
openmi auth list
openmi auth login
openmi auth logout
openmi auth ls
openmi export [sessionID]
openmi github [command]
openmi github install
openmi github run
openmi import <file>
openmi import https://opncd.ai/s/abc123
openmi import session.json
openmi mcp [command]
openmi mcp add
openmi mcp auth [name]
openmi mcp auth list
openmi mcp auth ls
openmi mcp auth my-oauth-server
openmi mcp auth sentry
openmi mcp debug <name>
openmi mcp debug my-oauth-server
openmi mcp list
openmi mcp logout [name]
openmi mcp logout my-oauth-server
openmi mcp ls
openmi models --refresh
openmi models [provider]
openmi models anthropic
openmi run [message..]
openmi run Explain the use of context in Go
openmi serve
openmi serve --cors http://localhost:5173 --cors https://app.example.com
openmi serve --hostname 0.0.0.0 --port 4096
openmi serve [--port <number>] [--hostname <string>] [--cors <origin>]
openmi session [command]
openmi session list
openmi session delete <sessionID>
openmi stats
openmi uninstall
openmi upgrade
openmi upgrade [target]
openmi upgrade v0.1.48
openmi web
openmi web --cors https://example.com
openmi web --hostname 0.0.0.0
openmi web --mdns
openmi web --mdns --mdns-domain myproject.local
openmi web --port 4096
openmi web --port 4096 --hostname 0.0.0.0
openmi.server.close()
```

## Slash commands and routes

```text
/agent
/auth/:id
/clear
/command
/config
/config/providers
/connect
/continue
/doc
/editor
/event
/experimental/tool?provider=<p>&model=<m>
/experimental/tool/ids
/export
/file?path=<path>
/file/content?path=<p>
/file/status
/find?pattern=<pat>
/find/file
/find/file?query=<q>
/find/symbol?query=<q>
/formatter
/global/event
/global/health
/help
/init
/instance/dispose
/log
/lsp
/mcp
/mnt/
/mnt/c/
/mnt/d/
/models
/oc
/openmi
/path
/project
/project/current
/provider
/provider/{id}/oauth/authorize
/provider/{id}/oauth/callback
/provider/auth
/q
/quit
/redo
/resume
/session
/session/:id
/session/:id/abort
/session/:id/children
/session/:id/command
/session/:id/diff
/session/:id/fork
/session/:id/init
/session/:id/message
/session/:id/message/:messageID
/session/:id/permissions/:permissionID
/session/:id/prompt_async
/session/:id/revert
/session/:id/share
/session/:id/shell
/session/:id/summarize
/session/:id/todo
/session/:id/unrevert
/session/status
/share
/summarize
/theme
/tui
/tui/append-prompt
/tui/clear-prompt
/tui/control/next
/tui/control/response
/tui/execute-command
/tui/open-help
/tui/open-models
/tui/open-sessions
/tui/open-themes
/tui/show-toast
/tui/submit-prompt
/undo
/Users/username
/Users/username/projects/*
/vcs
```

## CLI flags and short options

```text
--agent
--attach
--command
--continue
--cors
--cwd
--days
--dir
--dry-run
--event
--file
--force
--fork
--format
--help
--hostname
--hostname 0.0.0.0
--keep-config
--keep-data
--log-level
--max-count
--mdns
--mdns-domain
--method
--model
--models
--port
--print-logs
--project
--prompt
--refresh
--session
--share
--title
--token
--tools
--verbose
--version
--wait

-c
-d
-f
-h
-m
-n
-s
-v
```

## Environment variables

```text
AI_API_URL
AI_FLOW_CONTEXT
AI_FLOW_EVENT
AI_FLOW_INPUT
AICORE_DEPLOYMENT_ID
AICORE_RESOURCE_GROUP
AICORE_SERVICE_KEY
ANTHROPIC_API_KEY
AWS_ACCESS_KEY_ID
AWS_BEARER_TOKEN_BEDROCK
AWS_PROFILE
AWS_REGION
AWS_ROLE_ARN
AWS_SECRET_ACCESS_KEY
AWS_WEB_IDENTITY_TOKEN_FILE
AZURE_COGNITIVE_SERVICES_RESOURCE_NAME
AZURE_RESOURCE_NAME
CI_PROJECT_DIR
CI_SERVER_FQDN
CI_WORKLOAD_REF
CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_API_TOKEN
CLOUDFLARE_GATEWAY_ID
CONTEXT7_API_KEY
GITHUB_TOKEN
GITLAB_AI_GATEWAY_URL
GITLAB_HOST
GITLAB_INSTANCE_URL
GITLAB_OAUTH_CLIENT_ID
GITLAB_TOKEN
GITLAB_TOKEN_OPENMI
GOOGLE_APPLICATION_CREDENTIALS
GOOGLE_CLOUD_PROJECT
HTTP_PROXY
HTTPS_PROXY
K2_
MY_API_KEY
MY_ENV_VAR
MY_MCP_CLIENT_ID
MY_MCP_CLIENT_SECRET
NO_PROXY
NODE_ENV
NODE_EXTRA_CA_CERTS
NPM_AUTH_TOKEN
OC_ALLOW_WAYLAND
OPENMI_API_KEY
OPENMI_AUTH_JSON
OPENMI_AUTO_SHARE
OPENMI_CLIENT
OPENMI_CONFIG
OPENMI_CONFIG_CONTENT
OPENMI_CONFIG_DIR
OPENMI_DISABLE_AUTOCOMPACT
OPENMI_DISABLE_AUTOUPDATE
OPENMI_DISABLE_CLAUDE_CODE
OPENMI_DISABLE_CLAUDE_CODE_PROMPT
OPENMI_DISABLE_CLAUDE_CODE_SKILLS
OPENMI_DISABLE_DEFAULT_PLUGINS
OPENMI_DISABLE_LSP_DOWNLOAD
OPENMI_DISABLE_MODELS_FETCH
OPENMI_DISABLE_PRUNE
OPENMI_DISABLE_TERMINAL_TITLE
OPENMI_ENABLE_EXA
OPENMI_ENABLE_EXPERIMENTAL_MODELS
OPENMI_EXPERIMENTAL
OPENMI_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS
OPENMI_EXPERIMENTAL_DISABLE_COPY_ON_SELECT
OPENMI_EXPERIMENTAL_DISABLE_FILEWATCHER
OPENMI_EXPERIMENTAL_EXA
OPENMI_EXPERIMENTAL_FILEWATCHER
OPENMI_EXPERIMENTAL_ICON_DISCOVERY
OPENMI_EXPERIMENTAL_LSP_TOOL
OPENMI_EXPERIMENTAL_LSP_TY
OPENMI_EXPERIMENTAL_MARKDOWN
OPENMI_EXPERIMENTAL_OUTPUT_TOKEN_MAX
OPENMI_EXPERIMENTAL_OXFMT
OPENMI_EXPERIMENTAL_PLAN_MODE
OPENMI_ENABLE_QUESTION_TOOL
OPENMI_FAKE_VCS
OPENMI_GIT_BASH_PATH
OPENMI_MODEL
OPENMI_MODELS_URL
OPENMI_PERMISSION
OPENMI_PORT
OPENMI_SERVER_PASSWORD
OPENMI_SERVER_USERNAME
PROJECT_ROOT
RESOURCE_NAME
RUST_LOG
VARIABLE_NAME
VERTEX_LOCATION
XDG_CONFIG_HOME
```

## Package/module identifiers

```text
../../../config.mjs
@astrojs/starlight/components
@opencode-ai/plugin
@opencode-ai/sdk
path
shescape
zod

@
@ai-sdk/anthropic
@ai-sdk/cerebras
@ai-sdk/google
@ai-sdk/openai
@ai-sdk/openai-compatible
@File#L37-42
@modelcontextprotocol/server-everything
@openmi
```

## GitHub owner/repo slugs referenced in docs

```text
24601/openmi-zellij-namer
angristan/openmi-wakatime
LOWENDLAGANI/Openmi-cli
apps/openmi-agent
athal7/openmi-devcontainers
awesome-openmi/awesome-openmi
backnotprop/plannotator
ben-vargas/ai-sdk-provider-openmi-sdk
btriapitsyn/openchamber
BurntSushi/ripgrep
Cluster444/agentic
code-yeongyu/oh-my-openmi
darrenhinde/openmi-agents
different-ai/openmi-scheduler
different-ai/openwork
features/copilot
folke/tokyonight.nvim
franlol/openmi-md-table-formatter
ggml-org/llama.cpp
ghoulr/openmi-websearch-cited.git
H2Shami/openmi-helicone-session
hosenur/portal
jamesmurdza/daytona
jenslys/openmi-gemini-auth
JRedeker/openmi-morph-fast-apply
JRedeker/openmi-shell-strategy
kdcokenny/ocx
kdcokenny/openmi-background-agents
kdcokenny/openmi-notify
kdcokenny/openmi-workspace
kdcokenny/openmi-worktree
login/device
mohak34/openmi-notifier
morhetz/gruvbox
mtymek/openmi-obsidian
NeuralNomadsAI/CodeNomad
nick-vi/openmi-type-inject
NickvanDyke/openmi.nvim
NoeFabris/openmi-antigravity-auth
nordtheme/nord
numman-ali/openmi-openai-codex-auth
olimorris/codecompanion.nvim
panta82/openmi-notificator
rebelot/kanagawa.nvim
remorses/kimaki
sainnhe/everforest
shekohex/openmi-google-antigravity-auth
shekohex/openmi-pty.git
spoons-and-mirrors/subtask2
sudo-tee/openmi.nvim
supermemoryai/openmi-supermemory
Tarquinen/openmi-dynamic-context-pruning
Th3Whit3Wolf/one-nvim
upstash/context7
vtemian/micode
vtemian/octto
yetone/avante.nvim
zenobi-us/openmi-plugin-template
zenobi-us/openmi-skillful
```

## Paths, filenames, globs, and URLs

```text
./.openmi/themes/*.json
./<project-slug>/storage/
./config/#custom-directory
./global/storage/
.agents/skills/*/SKILL.md
.agents/skills/<name>/SKILL.md
.clang-format
.claude
.claude/skills
.claude/skills/*/SKILL.md
.claude/skills/<name>/SKILL.md
.env
.github/workflows/openmi.yml
.gitignore
.gitlab-ci.yml
.ignore
.NET SDK
.npmrc
.ocamlformat
.openmi
.openmi/
.openmi/agents/
.openmi/commands/
.openmi/commands/test.md
.openmi/modes/
.openmi/plans/*.md
.openmi/plugins/
.openmi/skills/<name>/SKILL.md
.openmi/skills/git-release/SKILL.md
.openmi/tools/
.well-known/openmi
{ type: "raw" \| "patch", content: string }
{file:path/to/file}
**/*.js
%USERPROFILE%/intelephense/license.txt
%USERPROFILE%\.cache\openmi
%USERPROFILE%\.config\openmi\openmi.jsonc
%USERPROFILE%\.config\openmi\plugins
%USERPROFILE%\.local\share\openmi
%USERPROFILE%\.local\share\openmi\log
<project-root>/.openmi/themes/*.json
<providerId>/<modelId>
<your-project>/.openmi/plugins/
~
~/...
~/.agents/skills/*/SKILL.md
~/.agents/skills/<name>/SKILL.md
~/.aws/credentials
~/.bashrc
~/.cache/openmi
~/.cache/openmi/node_modules/
~/.claude/CLAUDE.md
~/.claude/skills/
~/.claude/skills/*/SKILL.md
~/.claude/skills/<name>/SKILL.md
~/.config/openmi
~/.config/openmi/AGENTS.md
~/.config/openmi/agents/
~/.config/openmi/commands/
~/.config/openmi/modes/
~/.config/openmi/openmi.json
~/.config/openmi/openmi.jsonc
~/.config/openmi/plugins/
~/.config/openmi/skills/*/SKILL.md
~/.config/openmi/skills/<name>/SKILL.md
~/.config/openmi/themes/*.json
~/.config/openmi/tools/
~/.config/zed/settings.json
~/.local/share
~/.local/share/openmi/
~/.local/share/openmi/auth.json
~/.local/share/openmi/log/
~/.local/share/openmi/mcp-auth.json
~/.local/share/openmi/openmi.jsonc
~/.npmrc
~/.zshrc
~/code/
~/Library/Application Support
~/projects/*
~/projects/personal/
${config.github}/blob/dev/packages/sdk/js/src/gen/types.gen.ts
$HOME/intelephense/license.txt
$HOME/projects/*
$XDG_CONFIG_HOME/openmi/themes/*.json
agent/
agents/
build/
commands/
dist/
http://<wsl-ip>:4096
http://127.0.0.1:8080/callback
http://localhost:<port>
http://localhost:4096
http://localhost:4096/doc
https://app.example.com
https://AZURE_COGNITIVE_SERVICES_RESOURCE_NAME.cognitiveservices.azure.com/
https://opencode.ai/zen/v1/chat/completions
https://opencode.ai/zen/v1/messages
https://opencode.ai/zen/v1/models/gemini-3-flash
https://opencode.ai/zen/v1/models/gemini-3-pro
https://opencode.ai/zen/v1/responses
https://RESOURCE_NAME.openai.azure.com/
laravel/pint
log/
model: "anthropic/claude-sonnet-4-5"
modes/
node_modules/
openai/gpt-4.1
opencode.ai/config.json
openmi/<model-id>
openmi/gpt-5.1-codex
openmi/gpt-5.2-codex
openmi/kimi-k2
openrouter/google/gemini-2.5-flash
opncd.ai/s/<share-id>
packages/*/AGENTS.md
plugins/
project/
provider_id/model_id
provider/model
provider/model-id
rm -rf ~/.cache/openmi
skills/
skills/*/SKILL.md
src/**/*.ts
themes/
tools/
```

## Keybind strings

```text
alt+b
Alt+Ctrl+K
alt+d
alt+f
Cmd+Esc
Cmd+Option+K
Cmd+Shift+Esc
Cmd+Shift+G
Cmd+Shift+P
ctrl+a
ctrl+b
ctrl+d
ctrl+e
Ctrl+Esc
ctrl+f
ctrl+g
ctrl+k
Ctrl+Shift+Esc
Ctrl+Shift+P
ctrl+t
ctrl+u
ctrl+w
ctrl+x
DELETE
Shift+Enter
WIN+R
```

## Model ID strings referenced

```text
{env:OPENMI_MODEL}
anthropic/claude-3-5-sonnet-20241022
anthropic/claude-haiku-4-20250514
anthropic/claude-haiku-4-5
anthropic/claude-sonnet-4-20250514
anthropic/claude-sonnet-4-5
gitlab/duo-chat-haiku-4-5
lmstudio/google/gemma-3n-e4b
openai/gpt-4.1
openai/gpt-5
openmi/gpt-5.1-codex
openmi/gpt-5.2-codex
openmi/kimi-k2
openrouter/google/gemini-2.5-flash
```
