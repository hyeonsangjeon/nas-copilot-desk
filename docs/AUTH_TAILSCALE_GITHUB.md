# GitHub + Tailscale Auth

NAS Copilot Desk uses two identity gates in production:

1. Tailscale Serve must inject an allowed `Tailscale-User-Login` identity header.
2. The same browser must complete GitHub OAuth, and the returned immutable numeric
   GitHub user ID must be in the allowlist.

Desk trusts `Tailscale-User-*` headers only behind Tailscale Serve. In container
deployments, use a Unix-domain socket in a bind-mounted runtime directory so
the host Tailscale daemon (on a Linux server or Synology NAS) can reach Desk
without exposing container TCP. The server rejects non-loopback TCP binds
unconditionally.

For full Docker Compose and host setup steps, see [SELF_HOSTING.md](SELF_HOSTING.md)
and [deploy/tailscale-serve.template.json](../deploy/tailscale-serve.template.json).

## GitHub OAuth App

Create a GitHub OAuth App in GitHub settings:

- Application name: `NAS Copilot Desk` or another private name.
- Homepage URL: `https://your-device.your-tailnet.ts.net`
- Authorization callback URL:
  `https://your-device.your-tailnet.ts.net/auth/github/callback`
- Scopes: request none. Desk rejects a callback if GitHub returns any non-empty
  OAuth scope.

Desk uses Authorization Code with PKCE S256, unguessable state, server-side code
exchange, and a fresh `GET /user` identity check on every login. It authorizes
against numeric GitHub user IDs, not usernames or emails.

Official references:

- [GitHub OAuth app authorization](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)
- [GitHub PKCE support](https://github.blog/changelog/2025-07-14-pkce-support-for-oauth-and-github-app-authentication/)

## Environment

Use `.env.example` as a secret-free template. Required production values:

```bash
DESK_HOST=127.0.0.1
DESK_PORT=3000
DESK_UNIX_SOCKET=/runtime/desk.sock
DESK_DATABASE_FILE=/runtime/nas-copilot-desk.sqlite3
DESK_PROJECT_ROOTS=/workspaces
DESK_AUTO_WORKTREES=1
DESK_WORKTREE_ROOT=/runtime/worktrees
DESK_ALWAYS_APPROVE_GIT_PUSH=1
DESK_ACP_MODE=live
DESK_AUTH_MODE=github-tailscale
DESK_PUBLIC_ORIGIN=https://your-device.your-tailnet.ts.net
DESK_PREVIEW_ORIGIN=https://your-device.your-tailnet.ts.net:8443
DESK_PREVIEW_PORTS=3000,4173,5173,8000,8080,8888
DESK_GITHUB_CLIENT_ID=<oauth-client-id>
DESK_GITHUB_CLIENT_SECRET=<oauth-client-secret>
DESK_ALLOWED_GITHUB_USER_IDS=<numeric-github-user-id>[,<numeric-github-user-id>]
DESK_ALLOWED_TAILSCALE_LOGINS=you@example.com
DESK_SESSION_SECRET=<at-least-32-random-characters>
```

Optional closed-app PWA notifications additionally require a VAPID subject,
public key, and private key. Keep the private key only in the deployment secret
file. Review & Ship requires `gh auth status --hostname github.com` to succeed in
the same container user account that runs Desk.

Invalid IDs, missing production settings, weak session secrets, invalid
timeouts, relative Unix socket paths, and non-HTTPS production origins fail
startup.

## Tailscale Serve

Build the React app and run the production container (or Node 24 server) with
`DESK_UNIX_SOCKET` pointing to an absolute socket path under a directory that is
bind-mounted to the host:

```bash
npm run build
DESK_UNIX_SOCKET=/runtime/desk.sock npm run start:server
```

Example path mapping:

```text
Host path:      /srv/nas-copilot-desk/runtime/desk.sock
Container path: /runtime/desk.sock
```

On the host running Tailscale, publish the host-side socket path exclusively to
your tailnet:

```bash
sudo tailscale serve --bg --https=443 unix:/srv/nas-copilot-desk/runtime/desk.sock
sudo tailscale serve --bg --https=8443 unix:/srv/nas-copilot-desk/runtime/desk.sock
tailscale serve status --json
```

Desk routes main application requests (`:443`) and Preview Hub requests (`:8443`)
by the forwarded host and port. Verify both origins after every Serve
configuration change; the main origin must reject `/preview/*` paths and the
preview origin must reject Desk API paths (`/api/*`).

A dedicated Tailscale Service DNS name gives stronger cookie isolation, but a
Service host must be a tagged node and may require admin approval. On an
ordinary user-owned Linux or NAS node, the dedicated-port setup (`:8443`) is the
simple supported fallback. Because browser cookies do not distinguish ports,
Desk combines that fallback with strict preview CSP, stripped upstream
credentials, exact Origin validation for main-app mutations, and CSRF
protection.

This is tailnet-only Serve. Do not run `tailscale funnel`, do not configure a
router port forward, and do not bind Desk to a LAN or Tailscale IP.

Do not assume host `localhost:3000` reaches a bridge-networked Desk container. A
Docker TCP publish such as `0.0.0.0:3000` is not the production ingress for
Desk, because binding Desk to container `0.0.0.0` is unconditionally rejected to
preserve the trusted-header boundary. The Unix socket path keeps the backend off
TCP while still giving Tailscale Serve a local target.

Socket filesystem notes:

- Put the socket in a runtime directory shared between the container and host.
- Make the directory writable by the Desk process (`DESK_UID`/`DESK_GID`) and
  traversable by the host Tailscale daemon.
- Desk creates sockets with restrictive file permissions (`0600`) and removes
  its socket on clean shutdown.
- If a stale socket file remains after an unclean exit, Desk safely unlinks it
  only when it is actually a Unix socket. It refuses to replace regular files or
  symlinks.
- The SQLite/WAL Desk continuity store should live in the same persistent
  bind-mounted runtime directory. If `DESK_DATABASE_FILE` is not set, Desk
  derives `nas-copilot-desk.sqlite3` next to `DESK_UNIX_SOCKET`.
- `DESK_STATE_FILE` is a legacy JSON migration input only. Back it up before the
  first migration start; after successful import, SQLite is the source of truth.

Official references:

- [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)
- [tailscale serve command](https://tailscale.com/docs/reference/tailscale-cli/serve)

## Session Security

- Browser auth sessions are opaque, server-side, in-memory records.
- Desk conversation history is persisted separately as client-safe normalized
  events in the configured or derived SQLite database.
- Cookies are host-only `__Host-` cookies (`__Host-desk_session`,
  `__Host-desk_oauth`, `__Host-desk_csrf`) with `Secure`, `HttpOnly` for the
  session cookie, `SameSite=Lax`, and `Path=/`.
- Mutating HTTP routes require a CSRF token and exact `Origin` match.
- WebSockets require cookies, exact `Origin`, and a matching Tailscale identity.
- WebSocket sends revalidate the local session before each event, so logout or
  expiry stops later streaming.
- The session is bound to the exact Tailscale login captured during OAuth. A
  cookie replayed by another allowed Tailscale identity is rejected.

## Remaining Risks

- OAuth login state and browser auth sessions are in memory; server restart logs
  users out even though visible Desk conversation history is restored from
  SQLite.
- Desk attempts native session resume (ACP `session/load` for Copilot, native
  resume for Claude Code and Codex) when supported. If an underlying CLI can no
  longer load the persisted session ID, the next turn starts a fresh runtime
  context with bounded Desk recovery memory rather than fabricating hidden
  state.
- Production deployment still requires user-created GitHub OAuth credentials,
  optional VAPID secrets, and explicit Tailscale Serve activation for both
  origins.
- Tailscale Serve must remain the only production ingress. Desk has no LAN or
  public bind mode.

