# AI Factory Hub

One hub that gives a goal to several AI agents, checks their work with a model from another vendor, and
delivers only verified results. It implements *AI Factory Hub v3.0, Universal Multi-Agent & MCP
Orchestration Architecture*.

A run goes: goal, interview, plan you approve, steps built in parallel, checks and cross-vendor review, delivery.
Workflows are durable (Restate), so a restart continues where it stopped.

## Start

Runs on Linux, macOS, and Windows through WSL ([see below](#windows)). Needs Node.js 22.18 or newer and git. Install and sign in to the vendor CLIs you want to use (`claude`, `codex`).

```bash
npm ci
```

```bash
npm run setup
```

`setup` writes `.env` and prints your founder token. Then keep these two running in separate terminals:

```bash
npm run restate
```

```bash
npm start
```

Open http://127.0.0.1:4000 and sign in with the founder token. **Connectors** shows what each agent still
needs. Set keys under **Secrets**, or from the command line:

```bash
npm run vault -- set OPENAI_API_KEY
```

A code run needs at least two ready connectors from different vendors: one builds, the other reviews.

### Windows

Restate has no Windows build, so run everything inside WSL. In PowerShell as administrator:

```powershell
wsl --install -d Ubuntu
```

Restart if asked, open **Ubuntu** from the Start menu, and install Node.js and the vendor CLIs there. The versions
installed on Windows do not count:

```bash
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
```

Close and reopen Ubuntu, then:

```bash
nvm install 22
```

```bash
npm install -g @anthropic-ai/claude-code @openai/codex
```

Run `claude` and `codex login` once each to sign in. Clone the repository inside Ubuntu (for example in `~`, not
under `/mnt/c`) and follow the steps above. The dashboard opens in your normal Windows browser. A repository on
drive C is `/mnt/c/...` in the **Repository folder** field.

## How it fits together

| Path | Purpose |
|---|---|
| `hub.connectors.yaml` | Agents, tools, quota pools and safety buckets. Reloaded while the hub runs |
| `HUB.md`, `skills/`, `kb/` | Rules for every agent, a handbook per task type, and your reference material |
| `src/core/` | Manifest, router, guardrail, vault, store, and the durable workflows |
| `src/drivers/` | CLI, model API, MCP and plugin tools, e-mail and Telegram |
| `src/verify/` | Check commands, cross-vendor critic, normalizer for free-form replies |
| `src/mcp/`, `src/http/` | The hub's own MCP server (`/mcp`), dashboard API and inbound webhooks |
| `src/sink.ts` | The only code that delivers, and only with a passing verdict |
| `dashboard/` | Founder dashboard (Vite, React) |

Results go to `deliverables/<run>/`. With a repository, the hub also pushes the branch `factory/<run>` to it and
leaves your current branch alone. Runtime data is in `.hub/`, encrypted secrets in `vault/`.

### Add an agent or tool

Add an entry to `hub.connectors.yaml`. No code is needed for another CLI, OpenAI-compatible API or MCP server.
A local tool is a TypeScript module that exports `tools`, like `plugins/kb-search.ts`.

### Agents that connect to the hub

- **Pull over MCP** (Claude Duet): set `vault://CLAUDE_DUET_MCP_TOKEN`, then connect to `/mcp` with that bearer
  token, or to `/mcp/t/<token>` if the client accepts only a URL. That URL is a password.
- **Gemini Tasks**: set `HUB_MAIL_FROM` in `.env` and the secrets `SMTP_URL` and `GEMINI_BRIDGE_TOKEN`, then
  install `bridges/gemini-gmail-drive.gs`.
- **Telegram** (Instinct): set `TELEGRAM_BOT_TOKEN` and `INSTINCT_BRIDGE_TOKEN`, and point the bot's webhook to
  `/hooks/telegram/instinct` with the bridge token as `secret_token`. Bots can message each other only when
  Telegram's bot-to-bot mode is on.

These need a public HTTPS address. Publish only `/mcp` and `/hooks` through your tunnel, and set `HUB_PUBLIC_URL`.

## Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `HUB_FOUNDER_TOKEN`, `HUB_VAULT_KEY` | from `setup` | Dashboard sign-in, vault encryption. Losing the vault key loses the secrets |
| `HUB_HOST`, `HUB_PORT` | `127.0.0.1`, `4000` | Where the hub listens |
| `HUB_PUBLIC_URL` | local address | Address that agents use |
| `HUB_CHECK_IMAGE` | none | Docker image to run check commands in, instead of on this machine |
| `HUB_MAIL_FROM`, `OPENAI_MCP_TUNNEL_ID` | none | Used by `hub.connectors.yaml` |

## Safety limits you should know

- **Agent CLIs run on this machine as your user.** File tools of Claude Code are confined by a hook, and Codex uses
  its own sandbox, but shell commands are filtered only for obvious cases. For untrusted goals or repositories, run
  the whole hub in a container or VM.
- Check commands from the plan run on this machine unless `HUB_CHECK_IMAGE` is set. Read them before you approve.
- Any program on this machine can reach Restate's local ports. Never expose 8080, 9070 or 9080.
- The daily cap is computed from the `pricing` values in the manifest. Keep them up to date.
- Check each vendor's terms before you automate a consumer subscription.

## Develop

```bash
npm run typecheck
```

```bash
npm test
```

Integration tests start a real Restate server, with stand-ins for the vendor CLIs, model APIs and Telegram.
They need no accounts.
