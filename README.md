[English](README.md) | [한국어](README.ko.md)

# NAS Copilot Desk

**Self-hosted Mobile PWA & Desktop control plane for coding agents on your Linux server or NAS — featuring a pre-execution approval firewall, isolated Git worktrees, Tailscale Unix-socket isolation, and 7 official AI adapters.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](Dockerfile)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](tsconfig.base.json)
[![CI: Node 24 & Docker](https://img.shields.io/badge/CI-Node%2024%20%2B%20Docker%20Hardening-2ea44f)](.github/workflows/ci.yml)

<p align="center">
  <img src="docs/assets/mobile-approval-demo.gif" alt="Mobile PWA Pre-Execution Approval Firewall Demo" width="380" />
</p>

<details>
<summary><strong>Desktop Workbench &amp; Mobile Firewall Screenshots</strong></summary>

<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/assets/desktop-workbench.png" alt="NAS Copilot Desk Desktop Workbench" />
      <br />
      <sub><strong>Desktop Workbench</strong> — Session rail, live tool/diff timeline, approval controls, and right-hand inspector</sub>
    </td>
    <td width="32%" align="center">
      <img src="docs/assets/mobile-firewall.png" alt="NAS Copilot Desk Mobile Pre-Execution Approval Firewall" />
      <br />
      <sub><strong>Mobile PWA</strong> — Full-screen timeline with focused pre-execution approval sheet</sub>
    </td>
  </tr>
</table>

</details>

---

## Why NAS Copilot Desk?

Supervising long-running coding agents from a phone over SSH and `tmux` breaks down fast: sessions drop on mobile networks, diffs are unreadable on narrow screens, and autonomous loops can run destructive shell commands or push unreviewed commits while you are away.

NAS Copilot Desk replaces fragile terminal wrappers with a hardened, single-operator web and PWA control plane running on your own Linux server or NAS:

- **Pre-execution approval firewall:** Every shell command, file write, and `git push` pauses for an explicit human decision with risk classification, working directory, and exact command preview.
- **Isolated Git worktrees:** Clean repositories launch in dedicated branches and worktrees automatically, protecting your primary checkout and enabling concurrent agent sessions.
- **Zero-exposure private ingress:** The server binds exclusively to a Unix domain socket (or host loopback) behind tailnet-only **Tailscale Serve** plus **GitHub OAuth PKCE** — no open router ports, no Tailscale Funnel, no raw ACP TCP listener, and no Docker socket access.
- **Credentials stay on your server:** CLI auth tokens, API keys, build caches, and repositories never leave your host or appear in browser payloads.
- **Built for phone-first supervision:** Installable PWA, Remote Inbox for cross-session replies and approvals without context switching, isolated Preview Hub (`:8443`), reversible hidden-ref Git checkpoints, Review & Ship PR/merge gates, and optional metadata-only Web Push alerts.

---

## 60-Second Self-Hosting Quickstart

Deploy on any **Linux server** (Ubuntu / Debian / Fedora) or **Synology DSM Container Manager** with Docker Compose and tailnet-only Tailscale Serve:

```bash
# 1. Clone and prepare writable non-root bind mounts
git clone <your-repo-url> /srv/nas-copilot-desk
cd /srv/nas-copilot-desk
mkdir -p workspaces runtime desk-home

# 2. Configure your private environment file (never commit .env)
cp .env.example .env && chmod 600 .env
# Edit .env: set DESK_ACP_MODE=live, DESK_PUBLIC_ORIGIN, DESK_PREVIEW_ORIGIN,
# GitHub OAuth credentials, DESK_ALLOWED_GITHUB_USER_IDS, DESK_ALLOWED_TAILSCALE_LOGINS,
# and a 32+ char random DESK_SESSION_SECRET.

# 3. Build and launch the hardened non-root container (matching your host UID/GID)
DESK_UID="$(id -u)" DESK_GID="$(id -g)" docker compose up -d --build

# 4. Verify health directly over the Unix socket
curl --unix-socket /srv/nas-copilot-desk/runtime/desk.sock http://localhost/health

# 5. Publish exclusively to your tailnet via Tailscale Serve (never Tailscale Funnel)
sudo tailscale serve --bg --https=443 unix:/srv/nas-copilot-desk/runtime/desk.sock
sudo tailscale serve --bg --https=8443 unix:/srv/nas-copilot-desk/runtime/desk.sock
```

### Container Hardening by Default

| Control | Enforced in `docker-compose.yml` & `Dockerfile` |
| --- | --- |
| **Non-root user** | Runs as `${DESK_UID:-1000}:${DESK_GID:-1000}` (supports Synology DSM pre-existing GID `100`) |
| **Minimal Linux surface** | `cap_drop: [ALL]`, `no-new-privileges:true`, `read_only: true` rootfs with bounded `tmpfs` `/tmp` |
| **Zero container TCP ports** | No `ports:` published; ingress terminates at bind-mounted `./runtime/desk.sock` (`0600`) |
| **Zero Docker control** | `/var/run/docker.sock` is never mounted or accessed by the application |
| **Loopback-only safety** | Server unconditionally refuses non-loopback `DESK_HOST` binds (never `0.0.0.0`) |

For Synology DSM step-by-step setup, adapter login commands, backup/rollback procedures, and post-deploy verification checks, see the **[Self-Hosting Runbook](docs/SELF_HOSTING.md)** and **[Tailscale Serve Template](deploy/tailscale-serve.template.json)**.

---

## Pre-Execution Approval Firewall & Isolated Git Worktrees

NAS Copilot Desk puts deterministic human gates in front of every high-impact action:

- **Default `ask` permission mode:** Tool execution pauses until you explicitly approve or deny it from desktop, mobile sheet, or Remote Inbox. Duplicate browser tabs cannot resolve the same approval twice.
- **Automatic risk classification:** Every pending approval is classified before display as **`GIT PUSH`**, **`HIGH-RISK SHELL`** (destructive flags such as `rm -rf`, `git reset --hard`, `git clean -fd`, `curl | sh`, `sudo`, `dd`, `mkfs`), **`SHELL`**, or **`FILE WRITE`** with exact command and working directory context.
- **Default-on `DESK_ALWAYS_APPROVE_GIT_PUSH=1`:** Even when you temporarily enable scoped, visibly badged, reversible `yolo` mode on a single session, `git push` (including force pushes) and `gh pr merge` remain intercepted and require explicit human approval unless you deliberately opt out.
- **Isolated Git worktrees (`Auto` / `Isolated` / `Direct`):** With `DESK_AUTO_WORKTREES=1`, clean Git repositories automatically open in a Desk-managed branch and worktree under `DESK_WORKTREE_ROOT`, isolating concurrent sessions from your primary checkout. Dirty or non-Git directories fall back safely to `Direct` mode unless `Isolated` is chosen explicitly.
- **Reversible hidden-ref Git checkpoints:** Snapshots capture tracked and untracked files under hidden local Git refs without moving your branch or `HEAD`. Restoring a checkpoint stops the live runner and saves an automatic safety checkpoint first.
- **Review & Ship fixed-argv gates:** Committing, pushing, opening a PR, inspecting CI checks, and merging execute through fixed argument vectors (zero shell interpolation) and require a clean worktree, passing checks, and exact `MERGE #<number>` confirmation.

---

## Official Multi-Adapter Matrix

Every adapter uses **only its own official CLI, official SDK, user-supplied BYOK HTTPS endpoint, or loopback-guarded local inference server**. NAS Copilot Desk contains **zero unofficial billing proxies, zero cross-provider token routing, and zero credential scraping**.

| Adapter ID | Display Name | Upstream Integration | Authentication / Configuration | Capabilities & Guardrails |
| --- | --- | --- | --- | --- |
| `copilot` | **Copilot CLI (ACP)** | Official GitHub Copilot CLI (`copilot --acp --stdio` via `@agentclientprotocol/sdk`) | `copilot auth login` (or `copilot login`) in persistent home; `COPILOT_CLI_PATH` | Full tools, streaming, plans, approvals, native resume & compaction |
| `claude` | **Claude Code** | Official Anthropic `@anthropic-ai/claude-agent-sdk` & Claude Code CLI | Native `claude login` or `ANTHROPIC_API_KEY`; `CLAUDE_CLI_PATH` | Full tools, streaming, subagents, approvals, native session resume |
| `codex` | **Codex CLI** | Official OpenAI Codex CLI (`codex exec --json`) | Native `codex login` or `OPENAI_API_KEY`; `CODEX_CLI_PATH` | Full tools, sandboxed workspace-write / read-only modes, thread resume |
| `byok-openai` | **OpenAI-Compatible (BYOK)** | Official OpenAI or compatible HTTPS API | `DESK_OPENAI_API_KEY`, `DESK_OPENAI_BASE_URL`, `DESK_OPENAI_MODELS` | Safe chat/review mode; HTTPS-only, DNS-pinned external SSRF guard |
| `byok-anthropic` | **Anthropic-Compatible (BYOK)** | Official Anthropic or compatible HTTPS API | `DESK_ANTHROPIC_API_KEY`, `DESK_ANTHROPIC_BASE_URL`, `DESK_ANTHROPIC_MODELS` | Safe chat/review mode; HTTPS-only, DNS-pinned external SSRF guard |
| `ollama` | **Ollama (Local)** | Local Ollama server (`/api/chat`, `/api/tags`) | `DESK_OLLAMA_ENABLED=1`, `DESK_OLLAMA_BASE_URL`, `DESK_OLLAMA_MODELS` | Safe chat/review mode; **strict DNS-rebinding-safe loopback-only SSRF guard** |
| `mlx` | **Apple Silicon MLX (Local)** | Local `mlx_lm.server` OpenAI-compatible server | `DESK_MLX_ENABLED=1`, `DESK_MLX_BASE_URL`, `DESK_MLX_MODELS` | Safe chat/review mode; **strict DNS-rebinding-safe loopback-only SSRF guard** |

> **SSRF protection for local & BYOK endpoints:** Local `ollama` and `mlx` adapters resolve DNS before connecting, assert every resolved IPv4/IPv6 address is strictly loopback (`127.0.0.0/8` or `::1`), pin the validated IP on the outbound socket, and reject HTTP redirects. Optional trusted-LAN access (`DESK_LOCAL_LLM_ALLOW_PRIVATE_HOSTS=1`) still unconditionally blocks link-local, cloud metadata (`169.254.0.0/16`, `fe80::/10`), and redirects. External BYOK adapters require HTTPS and block loopback, private, CGNAT, link-local, and metadata IPs.

---

## Security Architecture

```mermaid
flowchart LR
    subgraph Ingress["Private Ingress & Identity"]
        PWA["Browser / Mobile PWA"]
        TS["Tailscale Serve<br/>HTTPS + Unix Socket<br/>(Funnel Disabled)"]
        AUTH["Dual Auth Gate<br/>Tailscale Login +<br/>GitHub OAuth PKCE"]
    end

    subgraph ControlPlane["Desk Backend (Non-Root, No Docker Socket)"]
        FW["Pre-Execution<br/>Approval Firewall<br/>(git push always gated)"]
        SUP["Session Supervisor<br/>Queue, Replay &amp; Lifecycle"]
        PREV["Preview Hub<br/>Isolated Origin :8443<br/>Credential Stripping"]
        PUSH["Metadata-Only<br/>Web Push (VAPID)"]
    end

    subgraph Adapters["7 Official Adapters"]
        CLI["Official CLI Agents<br/>Copilot ACP · Claude Code · Codex"]
        BYOK["BYOK HTTPS Adapters<br/>OpenAI · Anthropic<br/>(HTTPS SSRF Guard)"]
        LOCAL["Local LLM Adapters<br/>Ollama · Apple MLX<br/>(Loopback SSRF Guard)"]
    end

    subgraph Workspace["Isolated Storage & Delivery"]
        WT["Isolated Git Worktrees<br/>Auto / Isolated / Direct<br/>+ Hidden-Ref Checkpoints"]
        DB["SQLite / WAL Store<br/>Events, Queues &amp; Memory"]
        SHIP["Review &amp; Ship Gates<br/>Fixed-Argv PR &amp; Merge"]
    end

    PWA -->|"Tailnet HTTPS / WSS"| TS
    TS -->|"0600 Unix Socket"| AUTH
    AUTH -->|"__Host- Cookie + CSRF + Origin"| FW
    AUTH -->|"Host :8443"| PREV
    FW --> SUP
    SUP --> CLI
    SUP --> BYOK
    SUP --> LOCAL
    CLI --> WT
    SUP --> DB
    SUP --> SHIP
    SUP --> PUSH
    WT --> PREV
```

---

## Local Development & Verification

Requires **Node.js 24+** and **npm 10+**.

### 1. Install dependencies

```bash
npm ci
```

### 2. Run in deterministic mock mode (no external API keys required)

Create a local sample workspace (for example `/workspaces/demo-app` or any absolute folder on your machine), then start the backend and Vite web UI in separate terminals:

```bash
# Terminal 1 — Loopback backend in local-dev mock mode (never combine with Tailscale Serve)
DESK_PROJECT_ROOTS=/workspaces/demo-app \
DESK_ACP_MODE=mock \
DESK_AUTH_MODE=local-dev \
DESK_LOCAL_DEV_AUTH_BYPASS=1 \
DESK_HOST=127.0.0.1 \
DESK_PORT=3000 \
npm run dev:server
```

```bash
# Terminal 2 — React/Vite PWA dev server (proxies /api and /ws to 127.0.0.1:3000)
npm run dev:web
```

Open `http://127.0.0.1:5173` in your browser.

To run against live installed CLIs locally, switch `DESK_ACP_MODE=live` and sign in with each official CLI (`copilot auth login`, `claude login`, or `codex login`). To smoke-test the standalone ACP stdio handshake:

```bash
ACP_SMOKE_TIMEOUT_MS=60000 npm run smoke:acp
```

### 3. Run the full verification suite

```bash
npm run lint              # Zero-dependency OSS hygiene & secret scan
npm run typecheck         # TypeScript project-reference check
npm test                  # Unit tests (packages + web)
npm run test:integration  # Server HTTP, WebSocket, auth, firewall & adapter tests
npm run build             # Production server + PWA bundle build
```

---

## Documentation, Security, Contributing & License

- **[Self-Hosting Runbook](docs/SELF_HOSTING.md)** — Linux, Synology DSM, Docker Compose, Tailscale Serve, backup, upgrade & rollback
- **[Architecture](docs/ARCHITECTURE.md)** — Component boundaries, multi-adapter runtime, SSRF guard & threat model
- **[GitHub + Tailscale Auth](docs/AUTH_TAILSCALE_GITHUB.md)** — OAuth PKCE setup, Unix-socket Serve config & session security
- **[Product Brief](docs/PRODUCT_BRIEF.md)** — Scope, workflows, desktop/mobile UX invariants & boundaries
- **[Milestones](docs/MILESTONES.md)** — Delivery roadmap from M0 through V10 OSS hardening
- **[Internal Event Model](docs/EVENT_MODEL.md)** — Sequenced event envelope, approval states & redaction rules
- **[ACP Research & Smoke Notes](docs/ACP_RESEARCH.md)** — Official `@agentclientprotocol/sdk` stdio contract & verification
- **[Design Concepts](docs/DESIGN_CONCEPTS.md)** — Visual workbench, mobile approval sheets & design system direction
- **[Remote Operator UX Research](docs/REMOTE_INBOX_RESEARCH.md)** — Remote Inbox, queue & steering design rationale
- **[Security Policy](SECURITY.md)** — Vulnerability reporting, threat model & defense-in-depth invariants
- **[Contributing Guide](CONTRIBUTING.md)** — Development workflow, testing standards & strict official-adapter policy
- **[License](LICENSE)** — Released under the [MIT License](LICENSE)

