# Security Policy

## Supported Security Model

NAS Copilot Desk is engineered for **single-operator, self-hosted deployments** running on a private Linux server or NAS behind tailnet-only **Tailscale Serve**. It is **not** designed as a public-internet or multi-tenant SaaS service.

Security fixes are maintained on the default `main` branch. Please deploy from the latest verified commit or release tag and keep Node.js 24 LTS, container base images, and installed agent CLIs up to date.

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Please report suspected security issues privately through one of the following channels:

1. **GitHub Security Advisories (preferred):** Open a private vulnerability report via the repository's **Security → Advisories → Report a vulnerability** page.
2. **Maintainer security contact:** If advisories are unavailable, email the maintainer security alias (`security@example.com` — replace with your fork/deployment contact when operating privately).

Include enough detail to reproduce the issue safely:

- Affected component, version/commit, and deployment mode (`docker-compose`, Unix socket, Tailscale Serve, adapter ID)
- Clear reproduction steps or a minimal proof of concept
- Impact assessment (for example: auth bypass, SSRF, approval firewall bypass, secret leakage, path traversal)
- Do **not** include live tokens, OAuth secrets, cookies, or personal tailnet domains in reports

We aim to acknowledge private reports within **72 hours**, provide an initial triage assessment within **7 days**, and coordinate remediation and disclosure once a fix is verified.

---

## Threat Model & Defense-in-Depth Invariants

NAS Copilot Desk treats worktree contents, Git diffs, command outputs, agent logs, and CLI credentials as sensitive private data. The following security invariants are enforced in code and tested in CI:

### 1. Network & Ingress Isolation

- **Loopback / Unix-socket only:** The Desk backend unconditionally refuses to bind to `0.0.0.0` or any non-loopback network interface (`DESK_HOST` must be `127.0.0.1`, `::1`, or `localhost`).
- **Unix domain socket ingress:** Production Docker deployments expose **zero container TCP ports** and listen on a bind-mounted Unix socket (`DESK_UNIX_SOCKET`, created with mode `0600`). Stale files are only unlinked if verified to be an existing Unix socket (regular files and symlinks are refused).
- **Tailscale Serve only:** Remote access terminates at tailnet-only Tailscale Serve (`AllowFunnel: false`). Tailscale Funnel, public reverse proxies, raw ACP TCP (`--port`), and router port forwarding are unsupported and strongly discouraged.

### 2. Dual Authentication Gate & Browser Session Hardening

In production (`DESK_AUTH_MODE=github-tailscale`), every authenticated request and WebSocket must pass two independent gates:

- **Tailscale identity gate:** Tailscale Serve injects `Tailscale-User-Login`, which must match `DESK_ALLOWED_TAILSCALE_LOGINS` exactly.
- **GitHub OAuth PKCE gate:** Authorization Code flow with **PKCE S256**, unguessable state, server-side token exchange, zero OAuth scopes (non-empty scopes are rejected), and a fresh `GET /user` check validated against immutable numeric GitHub user IDs (`DESK_ALLOWED_GITHUB_USER_IDS`).
- **Session binding & cookies:** Browser auth sessions are opaque, server-side, in-memory records bound to the exact Tailscale login captured at login time (replaying a cookie under a different Tailscale identity is rejected). Cookies use `__Host-` prefixes (`__Host-desk_session`, `__Host-desk_oauth`, `__Host-desk_csrf`) with `Secure`, `SameSite=Lax`, `Path=/`, and `HttpOnly` on the session cookie.
- **CSRF & Origin enforcement:** Mutating HTTP endpoints require a matching CSRF token and exact `Origin` validation. WebSocket upgrades require valid cookies, exact `Origin`, and matching Tailscale identity, and re-verify session validity before streaming events.

### 3. Pre-Execution Approval Firewall & Fixed-Argv Delivery

- **Default `ask` mode:** Shell commands, file writes, and high-risk tool actions pause for explicit operator approval before execution. Approvals are classified (`GIT PUSH`, `HIGH-RISK SHELL`, `SHELL`, `FILE WRITE`, `TOOL`) and single-resolution enforced across tabs.
- **Mandatory `git push` gate (`DESK_ALWAYS_APPROVE_GIT_PUSH=1`):** Enabled by default. Even when an operator temporarily enables scoped, reversible `yolo` mode on a single session, `git push` (including force pushes) and `gh pr merge` continue to pause for explicit human confirmation.
- **No shell interpolation in delivery:** Review & Ship runs Git and GitHub CLI (`gh`) commands via fixed argument vectors only, operates exclusively on Desk-managed isolated worktrees while no runner is active, and requires exact `MERGE #<number>` confirmation plus passing checks before merging.

### 4. DNS-Rebinding-Safe SSRF Guard (Local LLM & BYOK Adapters)

Outbound model requests pass through `apps/server/src/ssrf-guard.ts`:

- **Local adapters (`ollama`, `mlx`):** Restricted by default to loopback (`localhost`, `127.0.0.1`, `::1`). Desk resolves DNS prior to connecting, verifies **every** resolved IPv4/IPv6 record is strictly loopback (`127.0.0.0/8` or `::1`), pins the validated IP via a custom socket `lookup` (preventing DNS rebinding), preserves the `Host` header, rejects embedded URL credentials/fragments, and blocks all HTTP `3xx` redirects. Even if `DESK_LOCAL_LLM_ALLOW_PRIVATE_HOSTS=1` is opted in for a trusted LAN host, link-local, cloud metadata (`169.254.0.0/16`, `fe80::/10`), unspecified/reserved IPs, and redirects remain blocked.
- **External BYOK adapters (`byok-openai`, `byok-anthropic`):** Require `https://`, reject `.localhost`/`.local`/`.internal` suffixes and all loopback, RFC 1918 private, CGNAT, link-local, ULA, and metadata IP ranges, pin the resolved IP, and block HTTP redirects.

### 5. Preview Hub Origin Isolation

- Production previews require a distinct HTTPS origin (`DESK_PREVIEW_ORIGIN`, such as a dedicated hostname or `:8443` Tailscale Serve listener).
- The main Desk origin rejects `/preview/*` routes, and the preview origin rejects Desk API/auth routes.
- Preview requests probe only configured loopback ports (`DESK_PREVIEW_PORTS`), strip Desk cookies, `Authorization`, and `Tailscale-User-*` headers before proxying upstream, enforce path containment on workspace artifacts, and apply restrictive response headers/CSP.

### 6. Container, Filesystem & Secret Hygiene

- **Hardened runtime container:** Non-root user (`DESK_UID`/`DESK_GID`, never UID `0`), `cap_drop: [ALL]`, `no-new-privileges:true`, read-only root filesystem with bounded `tmpfs` `/tmp`, resource limits, and **zero Docker socket mount**.
- **Path confinement:** Project selection, file reads, uploads, and diffs validate resolved paths strictly beneath configured `DESK_PROJECT_ROOTS`.
- **Client & log redaction:** `redactForClient()` and `redactJsonForClient()` scrub GitHub PATs, Anthropic/OpenAI keys, device codes, bearer headers, and secret key-value pairs before emitting payloads or structured logs.
- **Automated release hygiene:** `npm run lint` (`scripts/check-oss-hygiene.mjs`) fails closed on accidental secrets, `.env` files, personal paths/emails, real tailnet domains, and unauthorized adapter patterns.
