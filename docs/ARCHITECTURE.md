# Architecture

## Runtime Topology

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

The browser never connects directly to ACP, agent CLIs, local inference
servers, or Docker. The Desk backend owns every agent process and HTTP stream,
validates client commands, translates adapter activity into a stable internal
event model, enforces the pre-execution approval firewall, and persists
redacted session continuity in SQLite/WAL.

## Components

### Web/PWA Client

- Responsive React, Vite, and TypeScript application (`apps/web`).
- HTTP for bootstrap and durable resources; WebSocket for real-time session
  events, approvals, and commands.
- Holds no CLI credentials, OAuth tokens, or API keys.
- Replays session state after reconnect using monotonically increasing event
  sequence numbers.
- Installs as a PWA and supports optional metadata-only closed-app Web Push
  alerts.
- Collects line-referenced review comments into an editable composer prompt;
  annotating a diff never mutates the worktree by itself.

### Desk Backend

- Enforces the dual production identity gate (Tailscale Serve login header +
  GitHub OAuth PKCE numeric user ID allowlist) before opening API or WebSocket
  routes.
- Maintains the `DESK_PROJECT_ROOTS` allowlist and confines all file, upload,
  checkpoint, and diff operations beneath approved roots.
- Starts, supervises, and cleans up all 7 official adapters behind a unified
  runner contract.
- Redacts sensitive environment values, tokens, API keys, cookies, and bearer
  headers from logs and client payloads (`redactForClient`,
  `redactJsonForClient`).
- Exposes `/health` independently from agent session state so container and
  Unix-socket probes remain deterministic.
- Routes Preview Hub traffic exclusively on a separate HTTPS origin
  (`DESK_PREVIEW_ORIGIN`) and strips Desk cookies, `Authorization`, and
  `Tailscale-User-*` headers before proxying upstream.
- Executes Review & Ship and Agent Control Center inventory commands through
  fixed argument vectors (`execFile` / `spawn` without a shell).
- Installs manual Copilot CLI updates into a fixed, non-root user path beneath
  `/home/desk/.local/share/nas-copilot-desk/copilot-cli`, preserving the image
  binary as fallback and never mutating running sessions in place.

### Official Multi-Adapter Layer

Every adapter integrates strictly with its own official CLI, SDK, HTTPS API, or
local loopback server. Desk never proxies one provider's billing or credentials
into another provider's runtime.

1. **Copilot CLI (`copilot`) — `packages/acp-adapter`:** Uses official
   `@agentclientprotocol/sdk` over stdio (`copilot --acp --stdio`), never raw
   ACP TCP. Authenticates via `copilot auth login` (or `copilot login`) inside
   persistent `/home/desk`. Supports full tools, approvals, streaming, plans,
   live model discovery, native `session/load` resume, and `/compact`.
2. **Claude Code (`claude`) — `apps/server/src/claude-runtime.ts`:** Uses the
   official `@anthropic-ai/claude-agent-sdk` and Claude Code CLI with the
   operator's native `claude login` or `ANTHROPIC_API_KEY`. Supports full
   Claude Code tools, subagents, streaming, native session resume, and
   pre-execution approval callbacks via `canUseTool`.
3. **Codex CLI (`codex`) — `apps/server/src/codex-runtime.ts`:** Runs the
   official OpenAI Codex CLI (`codex exec --json` and `codex exec resume`) with
   native `codex login` or `OPENAI_API_KEY`. Enforces read-only or
   workspace-write sandboxing based on operating mode.
4. **BYOK HTTPS Adapters (`byok-openai`, `byok-anthropic`) —
   `apps/server/src/byok-runtime.ts`:** Connects to official OpenAI-compatible
   or Anthropic-compatible HTTPS endpoints using `DESK_OPENAI_API_KEY` or
   `DESK_ANTHROPIC_API_KEY`. Runs in safe chat/review mode (no host tool
   execution) behind the external HTTPS SSRF guard.
5. **Local Inference Adapters (`ollama`, `mlx`) —
   `apps/server/src/local-llm-runtime.ts`:** Connects to local Ollama
   (`/api/chat`, `/api/tags`) or Apple Silicon `mlx_lm.server` OpenAI-compatible
   endpoints in safe chat/review mode behind the strict DNS-rebinding-safe
   loopback SSRF guard.

### Pre-Execution Approval Firewall & Session Supervisor

- **Risk classification & default `ask` mode:** `classifyApprovalRisk()` labels
  every pending permission request as `GIT PUSH`, `HIGH-RISK SHELL`, `SHELL`,
  `FILE WRITE`, or `TOOL` before emitting `approval.requested`.
- **Mandatory `git push` gate:** With `DESK_ALWAYS_APPROVE_GIT_PUSH=1`
  (default), `git push` (including force pushes) and `gh pr merge` are always
  intercepted for explicit human approval — even when a single session has
  scoped, reversible `yolo` mode enabled.
- **Process supervision:** Enforces one owner and explicit lifecycle state per
  child process, supports attach/detach/reconnect, graceful cancellation,
  configurable concurrency (`DESK_MAX_CONCURRENT_SESSIONS`), and exact
  working-directory collision checks.
- **Single-resolution approvals:** Prevents duplicate browser tabs from
  resolving the same approval independently.
- **Durable SQLite/WAL store:** Persists bounded client-safe session metadata,
  sequenced events, prompt queues, pinned project notes, and Web Push
  subscriptions. In Unix-socket mode, defaults to a sibling
  `nas-copilot-desk.sqlite3` file in the runtime directory.
- **Cross-adapter continuity:** Stores native runtime session IDs independently
  and supplies a bounded recovery summary (recent turns, plan, changed files,
  and pinned project notes) on cross-adapter handoff or native resume fallback.

### DNS-Rebinding-Safe SSRF Guard (`apps/server/src/ssrf-guard.ts`)

- **Local LLM policy (`ollama`, `mlx`):** Allows only `localhost`, `127.0.0.1`,
  and `::1` by default. Resolves DNS before opening a socket, verifies every
  returned IPv4/IPv6 address is strictly loopback (`127.0.0.0/8` or `::1`),
  pins the validated IP via a custom Node `lookup` function, preserves the
  original `Host` header, rejects URL credentials/fragments, and blocks all
  `3xx` HTTP redirects. Optional `DESK_LOCAL_LLM_ALLOW_PRIVATE_HOSTS=1` permits
  a separate trusted LAN host while continuing to block link-local, cloud
  metadata (`169.254.0.0/16`, `fe80::/10`), reserved ranges, and redirects.
- **External BYOK policy (`byok-openai`, `byok-anthropic`):** Requires
  `https://`, rejects `.localhost`/`.local`/`.internal` hostnames and all
  loopback, private RFC 1918, CGNAT, link-local, ULA, and metadata IP ranges,
  pins the validated IP, and blocks redirects.

### Workspace Manager

- `Auto` mode creates an isolated branch and Git worktree under
  `DESK_WORKTREE_ROOT` for clean repositories.
- `Isolated` mode starts from committed `HEAD`, keeping dirty source checkout
  changes separate from the session.
- Dirty or non-Git folders fall back safely to `Direct` mode unless `Isolated`
  is explicitly chosen.
- Managed worktrees are removed only when clean unless the operator confirms
  discarding uncommitted changes; branches are preserved.
- Reversible hidden-ref checkpoints snapshot tracked and untracked files using
  a temporary Git index without moving the branch or `HEAD`, saving an
  automatic safety checkpoint before any restore.

### Runtime Center (Preview Hub)

- Probes only configured loopback ports (`DESK_PREVIEW_PORTS`) and never
  accepts arbitrary upstream hosts.
- Proxies HTTP and WebSocket/HMR traffic exclusively on `DESK_PREVIEW_ORIGIN`.
- Strips Desk cookies, `Authorization`, and `Tailscale-User-*` headers,
  rewrites local absolute paths, and applies restrictive security headers/CSP.
- Serves only allowlisted workspace artifact roots with path containment and
  size limits.

### Delivery Manager (Review & Ship)

- Operates only on Desk-managed isolated worktrees while no agent process is
  actively running.
- Commits files, pushes the exact Desk branch, creates draft/ready PRs, and
  inspects CI checks via fixed argument vectors to `git` and `gh`.
- Requires a clean worktree, non-draft open PR, clean merge state, passing
  checks, and exact `MERGE #<number>` confirmation before merging.

## Deployment & Security Boundary

- **Portable hardened container:** `Dockerfile` (Node 24 LTS, non-root
  `DESK_UID`/`DESK_GID`) and `docker-compose.yml` enforce `cap_drop: [ALL]`,
  `no-new-privileges:true`, `read_only: true` rootfs, zero published container
  TCP ports, and zero Docker socket access. See [SELF_HOSTING.md](SELF_HOSTING.md).
- **Private ingress only:** Tailnet-only Tailscale Serve terminates HTTPS on
  `:443` (Desk) and `:8443` (Preview Hub) and proxies to bind-mounted
  `runtime/desk.sock` (`0600`). `AllowFunnel` must remain `false`, and no router
  ports are forwarded.
- **Session & cookie isolation:** In-memory server-side sessions use `__Host-`
  cookies (`Secure`, `SameSite=Lax`, `HttpOnly` on session cookie), CSRF tokens,
  exact `Origin` validation, and Tailscale identity binding.
- **Coexistence with host editors:** Local editors or SSH tools may coexist on
  the same host, provided only one tool modifies a given worktree at a time.
  Isolated Git worktrees keep concurrent agent work safely separated.

