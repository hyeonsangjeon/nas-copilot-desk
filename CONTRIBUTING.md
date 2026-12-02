# Contributing to NAS Copilot Desk

Thank you for your interest in improving **NAS Copilot Desk**. This project is built as a security-first, single-operator control plane for supervising coding agents on private Linux servers and NAS hardware.

## Local Development Setup

### Prerequisites

- **Node.js 24+** and **npm 10+**
- **Git 2.30+** (for worktree and checkpoint tests)
- Optional: Docker + Docker Compose v2 to test container builds and hardening checks

### Install & Run Locally

```bash
npm ci
```

Run the backend in deterministic mock mode (no external API keys or CLIs required) against any local absolute workspace path such as `/workspaces/demo-app`:

```bash
# Terminal 1: Backend in mock local-dev mode
DESK_PROJECT_ROOTS=/workspaces/demo-app \
DESK_ACP_MODE=mock \
DESK_AUTH_MODE=local-dev \
DESK_LOCAL_DEV_AUTH_BYPASS=1 \
DESK_HOST=127.0.0.1 \
DESK_PORT=3000 \
npm run dev:server
```

```bash
# Terminal 2: React/Vite PWA frontend (proxies /api and /ws to 127.0.0.1:3000)
npm run dev:web
```

Open `http://127.0.0.1:5173`. Never combine `DESK_AUTH_MODE=local-dev` or `DESK_LOCAL_DEV_AUTH_BYPASS=1` with Tailscale Serve or any network-accessible listener.

## Required Verification Checks

Before opening a pull request, run the full local verification suite (matching `.github/workflows/ci.yml`):

```bash
npm run lint              # OSS hygiene, secret, host-path & policy check
npm run typecheck         # TypeScript project references check
npm test                  # Unit tests (packages/* and apps/web)
npm run test:integration  # Server HTTP, WebSocket, auth, firewall & adapter tests
npm run build             # Production server + PWA bundle build
```

If you modify `Dockerfile` or `docker-compose.yml`, also verify:

```bash
docker compose config --quiet
docker build --target runtime -t nas-copilot-desk:local .
docker run --rm --entrypoint id nas-copilot-desk:local -u   # Must NOT be 0
```

## Architecture & Security Principles

Every contribution must preserve these core invariants:

1. **Adapter isolation:** Keep protocol and vendor specifics behind the runner/adapter boundary (`packages/acp-adapter` and `apps/server/src/*-runtime.ts`) so upstream CLI or preview protocol changes never leak into the frontend.
2. **Pre-execution approval firewall first:** Default all tool/command execution to explicit human approval (`ask` mode). Any autonomous mode must remain visibly badged, scoped to a single session, reversible, and still respect `DESK_ALWAYS_APPROVE_GIT_PUSH=1`. Never introduce silent auto-approval bypasses.
3. **Zero Docker socket access:** Never mount `/var/run/docker.sock` or introduce container-control endpoints inside the browser-facing app.
4. **Loopback / Unix-socket transport only:** Never expose raw ACP TCP listeners or bind the Desk HTTP server to `0.0.0.0` or public interfaces.
5. **Fixed-argv subprocess execution:** Execute Git, GitHub CLI, and agent CLI commands via fixed argument vectors (`execFile` / `spawn` without a shell) — never interpolate untrusted input into shell strings.
6. **Strict SSRF & secret hygiene:** Route external BYOK and local LLM requests through `apps/server/src/ssrf-guard.ts`. Never expose credentials, tokens, device codes, cookies, or personal host paths in client payloads, logs, tests, screenshots, or documentation.

## Strict ToS & Official Adapter Policy

NAS Copilot Desk integrates **only** with official, provider-sanctioned interfaces:

- **Official CLIs & SDKs:** GitHub Copilot CLI (`copilot --acp --stdio`), Anthropic Claude Code (`@anthropic-ai/claude-agent-sdk`), and OpenAI Codex CLI (`codex exec --json`), each using its own native login or official provider API key.
- **Official BYOK HTTPS APIs:** OpenAI-compatible and Anthropic-compatible HTTPS endpoints configured with the operator's own API keys.
- **Local inference servers:** Local Ollama and Apple Silicon MLX servers protected by the DNS-rebinding-safe loopback SSRF guard.

We **will not accept** pull requests that add or facilitate:

- Cross-provider billing proxies or billing-bypass bridges (routing one vendor's SDK/CLI over another vendor's subscription or internal endpoints)
- Credential scraping, cookie extraction, or undocumented upstream endpoint harvesting
- Permission or approval-firewall bypasses

## Pull Request Guidelines

- Keep changes focused, milestone-sized, and backed by targeted unit or integration tests.
- For UI changes, verify both desktop and mobile (`390x844`) viewports in a real browser and ensure zero console errors.
- Use generic placeholder paths (`/workspaces/demo-app`, `/srv/nas-copilot-desk`) and RFC-safe placeholder domains (`your-device.your-tailnet.ts.net`, `you@example.com`) in code, tests, fixtures, and documentation.
- Confirm `npm run lint` passes with zero violations before submitting.
