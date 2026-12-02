# Self-Hosting Runbook

Deploy **NAS Copilot Desk** in under 60 seconds on any Linux server or Synology
NAS using Docker Compose and tailnet-only **Tailscale Serve** over a Unix domain
socket — with zero published container TCP ports, zero router port forwarding,
and zero Docker socket exposure.

## Prerequisites

- **Docker Engine + Docker Compose v2** (or Synology DSM Container Manager)
- **Tailscale** installed on the host with HTTPS certificates enabled in your
  tailnet admin console (MagicDNS hostname such as
  `your-device.your-tailnet.ts.net`)
- A **GitHub OAuth App** for production login (see
  [docs/AUTH_TAILSCALE_GITHUB.md](AUTH_TAILSCALE_GITHUB.md)):
  - Homepage URL: `https://your-device.your-tailnet.ts.net`
  - Callback URL: `https://your-device.your-tailnet.ts.net/auth/github/callback`
  - OAuth scopes: **none** (Desk rejects non-empty scopes)
- Your numeric GitHub user ID (`gh api user --jq .id`, or view your GitHub account API record)

---

## 1. 60-Second Quickstart (Generic Linux: Ubuntu / Debian / Fedora)

```bash
# 1. Clone and enter the repository (example host directory: /srv/nas-copilot-desk)
git clone <your-repo-url> /srv/nas-copilot-desk
cd /srv/nas-copilot-desk

# 2. Pre-create writable bind-mount directories owned by your non-root user
mkdir -p workspaces runtime desk-home

# 3. Create your private environment file (never commit .env)
cp .env.example .env
chmod 600 .env
```

Edit `.env` and fill in your production values:

```dotenv
DESK_ACP_MODE=live
DESK_AUTH_MODE=github-tailscale
DESK_PUBLIC_ORIGIN=https://your-device.your-tailnet.ts.net
DESK_PREVIEW_ORIGIN=https://your-device.your-tailnet.ts.net:8443
DESK_GITHUB_CLIENT_ID=<your-oauth-client-id>
DESK_GITHUB_CLIENT_SECRET=<your-oauth-client-secret>
DESK_ALLOWED_GITHUB_USER_IDS=<your-numeric-github-id>
DESK_ALLOWED_TAILSCALE_LOGINS=you@example.com
DESK_SESSION_SECRET=<output-of-openssl-rand-hex-32>
DESK_ALWAYS_APPROVE_GIT_PUSH=1
```

Build and start the hardened container (matching your host UID/GID):

```bash
DESK_UID="$(id -u)" DESK_GID="$(id -g)" docker compose up -d --build
```

Verify the Unix socket health endpoint locally:

```bash
curl --unix-socket /srv/nas-copilot-desk/runtime/desk.sock http://localhost/health
# Expected: {"ok":true}
```

Publish the Unix socket exclusively to your tailnet via **Tailscale Serve**
(matching [deploy/tailscale-serve.template.json](../deploy/tailscale-serve.template.json)):

```bash
# Main Desk application origin (HTTPS :443)
sudo tailscale serve --bg --https=443 unix:/srv/nas-copilot-desk/runtime/desk.sock

# Isolated Preview Hub origin (HTTPS :8443)
sudo tailscale serve --bg --https=8443 unix:/srv/nas-copilot-desk/runtime/desk.sock

# Confirm Funnel is disabled and both listeners target the Unix socket
tailscale serve status --json
```

Open `https://your-device.your-tailnet.ts.net` from any device on your tailnet
and sign in with GitHub OAuth.

> **Local-only evaluation (without Tailscale):** Never combine `local-dev` mode
> with Tailscale Serve or exposed ports. For quick offline testing on a Linux
> machine, set `DESK_AUTH_MODE=local-dev`, `DESK_LOCAL_DEV_AUTH_BYPASS=1`,
> `DESK_PUBLIC_ORIGIN=http://127.0.0.1:3000`, and `DESK_UNIX_SOCKET=` in `.env`,
> uncomment `network_mode: host` in `docker-compose.yml` (Desk refuses `0.0.0.0`
> so host loopback binds strictly to `127.0.0.1:3000`), or run
> `npm run build && npm run start:server` directly on loopback.

---

## 2. Synology DSM Container Manager

Synology DSM assigns non-standard UIDs and places standard users in GID `100`
(`users`), which already exists in Debian base images. The `Dockerfile` handles
pre-existing GIDs cleanly via build args.

### Step 1: Discover your Synology UID and GID

SSH into your Synology NAS as your operator account and run:

```bash
id
# Example output: uid=1026(operator) gid=100(users) groups=100(users),...
```

### Step 2: Create persistent shared folder directories

```bash
sudo mkdir -p /volume1/docker/nas-copilot-desk/{workspaces,runtime,desk-home}
sudo chown -R 1026:100 /volume1/docker/nas-copilot-desk/{workspaces,runtime,desk-home}
```

### Step 3: Configure `.env` for Synology paths and UID/GID

Place the repository (or `Dockerfile`, `docker-compose.yml`, and `.env`) under
`/volume1/docker/nas-copilot-desk` and set these overrides in `.env`:

```dotenv
DESK_UID=1026
DESK_GID=100
DESK_HOST_WORKSPACES=/volume1/docker/nas-copilot-desk/workspaces
DESK_HOST_RUNTIME=/volume1/docker/nas-copilot-desk/runtime
DESK_HOST_HOME=/volume1/docker/nas-copilot-desk/desk-home
```

Also fill in the GitHub OAuth and Tailscale variables from Section 1.

### Step 4: Build and launch

Start via **Container Manager → Project** (pointing at
`/volume1/docker/nas-copilot-desk/docker-compose.yml`) or over SSH:

```bash
cd /volume1/docker/nas-copilot-desk
docker compose up -d --build
```

### Step 5: Publish the Unix socket with Tailscale Serve on DSM

Do **not** open DSM firewall ports or add a public Reverse Proxy rule. On the
Synology host, bind Tailscale Serve directly to the shared runtime socket:

```bash
sudo tailscale serve --bg --https=443 unix:/volume1/docker/nas-copilot-desk/runtime/desk.sock
sudo tailscale serve --bg --https=8443 unix:/volume1/docker/nas-copilot-desk/runtime/desk.sock
tailscale serve status
```

Verify the container health and socket reachability:

```bash
curl --unix-socket /volume1/docker/nas-copilot-desk/runtime/desk.sock http://localhost/health
```

> **DSM socket permission note:** Desk creates `desk.sock` with mode `0600`
> owned by `DESK_UID`. When `tailscaled` runs as `root` on DSM, it can connect
> directly as long as `/volume1/docker/nas-copilot-desk/runtime` is traversable.
> If you see a permission error in `tailscale serve status`, verify the user
> running `tailscaled` (`ps -ef | grep tailscaled`) and ensure parent folder
> ACLs allow traversal.

---

## 3. Official Adapter Configuration

NAS Copilot Desk exclusively integrates official agent CLIs, official HTTPS
BYOK APIs, and loopback-guarded local inference servers. Credentials stay inside
the container's persistent `/home/desk` bind mount or server-side `.env` and are
never exposed to the browser.

### GitHub Copilot CLI (`copilot` — ACP over stdio)

- Bundled with the image at `/app/node_modules/.bin/copilot` and spawned only as
  `copilot --acp --stdio` by the Desk backend (raw ACP TCP is never exposed).
- Authenticate once inside the persistent `/home/desk` volume:
  ```bash
  docker compose exec -it desk copilot auth login
  ```
- Optional: authenticate GitHub CLI (`gh`) inside the same user home if you use
  Review & Ship PR creation and merge checks:
  ```bash
  docker compose exec -it desk gh auth login --hostname github.com
  ```
- Manual Copilot CLI updates triggered from Agent Control Center install under
  `/home/desk/.local/share/nas-copilot-desk/copilot-cli`, which is first on
  `PATH` and persists across container rebuilds without root privileges.

### Anthropic Claude Code (`claude`)

- Uses the official Anthropic Claude Code CLI via your native Claude login
  stored under `/home/desk` or your own `ANTHROPIC_API_KEY` in `.env`.
- If you install the `claude` CLI into the persistent user volume
  (`/home/desk/.local/bin/claude`), it is automatically on `PATH`; otherwise set
  `CLAUDE_CLI_PATH` in `.env`.

### OpenAI Codex CLI (`codex`)

- Uses the official OpenAI Codex CLI via your native Codex login stored under
  `/home/desk` or your own `OPENAI_API_KEY` in `.env`.
- Install into `/home/desk/.local/bin/codex` or set `CODEX_CLI_PATH` in `.env`.

### BYOK OpenAI-Compatible & Anthropic-Compatible (`byok-openai`, `byok-anthropic`)

- Configure your own API keys in `.env` (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
  and optional HTTPS base URL overrides).
- Outbound requests are validated against HTTPS and never pass keys to client
  payloads or logs.

### Local Ollama (`ollama`) & Apple Silicon MLX (`mlx`) — Loopback SSRF Guard

To prevent Server-Side Request Forgery (SSRF) against LAN services, NAS admin
panels, or cloud metadata IPs (`169.254.169.254`), Desk enforces a **strict
loopback-only SSRF guard** (`127.0.0.1`, `::1`, `localhost`) for local inference
adapters. Non-loopback hostnames (including LAN IPs and `host.docker.internal`)
are rejected.

- **Ollama in Docker (zero LAN ports):** Uncomment the optional `ollama` service
  in `docker-compose.yml` (`profiles: ["local-ollama"]`). Because it uses
  `network_mode: "service:desk"` and `OLLAMA_HOST=127.0.0.1:11434`, Desk reaches
  Ollama over container loopback at `http://127.0.0.1:11434` while exposing zero
  ports to the host or LAN:
  ```bash
  docker compose --profile local-ollama up -d
  docker compose --profile local-ollama exec ollama ollama pull qwen2.5-coder:14b
  ```
- **Ollama on the Linux host:** Keep Ollama bound strictly to `127.0.0.1:11434`
  and run Desk with `network_mode: host` (still keeping `DESK_HOST=127.0.0.1`
  and `DESK_UNIX_SOCKET=/runtime/desk.sock`) so both processes share host
  loopback without opening LAN ports.
- **Apple Silicon MLX (`mlx_lm.server`):** Run `mlx_lm.server` directly on
  loopback on an Apple Silicon host alongside native Desk:
  ```bash
  mlx_lm.server --model mlx-community/Qwen2.5-Coder-14B-Instruct-4bit --host 127.0.0.1 --port 8080
  ```
  Point the `mlx` adapter to `http://127.0.0.1:8080` so model inference stays
  strictly local and never opens a LAN port.

---

## 4. Pre-Execution Approval Firewall & Isolated Git Worktrees

- **Default `ask` mode:** Every shell command, file mutation, or risky action
  pauses for an explicit human Approve/Deny decision in desktop or mobile UI.
- **Autonomous mode guardrails:** Autonomous (`yolo`) mode is strictly scoped to
  a single session, visibly badged, and reversible at any time.
- **Mandatory `git push` gate (`DESK_ALWAYS_APPROVE_GIT_PUSH=1`):** Enabled by
  default in `docker-compose.yml`. Even in a session running autonomous mode,
  every `git push` command is intercepted and requires explicit human approval.
- **Isolated Git worktrees:** With `DESK_AUTO_WORKTREES=1` and
  `DESK_WORKTREE_ROOT=/runtime/worktrees`, clean Git repositories under
  `/workspaces` automatically launch in isolated branches/worktrees, protecting
  your primary checkout. Review & Ship executes Git/GitHub CLI operations via
  fixed argument vectors (never shell interpolation) and requires exact
  `MERGE #<number>` confirmation before merging.

---

## 5. Backup, Upgrade, Rollback & Security Verification

### Backup

Back up the runtime database and operator secrets before upgrades or on a
scheduled NAS snapshot:

```bash
# Stop Desk briefly for a clean SQLite/WAL checkpoint copy
docker compose stop desk
mkdir -p backups
cp runtime/nas-copilot-desk.sqlite3* backups/
chmod 600 backups/nas-copilot-desk.sqlite3*
docker compose start desk
```

- Back up `.env` securely offline (`chmod 600`; never commit to Git).
- Back up `desk-home/` only to encrypted private storage (it contains CLI auth
  tokens).
- Back up `workspaces/` using normal Git remotes or NAS snapshots.

### Upgrade

```bash
git pull --ff-only
docker compose build --pull
docker compose up -d
docker compose ps
curl --unix-socket ./runtime/desk.sock http://localhost/health
```

### Rollback

```bash
docker compose stop desk
git checkout <previous-known-good-tag-or-commit>
# Optional: restore pre-upgrade SQLite snapshot if schema or data changed
# cp backups/nas-copilot-desk.sqlite3* runtime/
docker compose up -d --build
```

### Security Verification Checklist

Run these checks after every initial deployment or infrastructure change:

```bash
CID="$(docker compose ps -q desk)"

# 1. Non-root runtime user (must NOT be uid=0)
docker compose exec desk id

# 2. All capabilities dropped, no-new-privileges enabled, read-only rootfs
docker inspect --format 'CapDrop={{.HostConfig.CapDrop}} SecurityOpt={{.HostConfig.SecurityOpt}} ReadOnly={{.HostConfig.ReadonlyRootfs}}' "$CID"
# Expected: CapDrop=[ALL] SecurityOpt=[no-new-privileges:true] ReadOnly=true

# 3. Zero Docker socket mounted (output must NOT include docker.sock)
docker inspect --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{println}}{{end}}' "$CID"

# 4. Zero container TCP ports published (PORTS column must be empty)
docker compose ps

# 5. Tailscale Serve is strictly tailnet-only (AllowFunnel must be false)
tailscale serve status --json
tailscale funnel status

# 6. Verify origin isolation:
#    - Main origin rejects preview routes:   https://your-device.your-tailnet.ts.net/preview/test  -> 404
#    - Preview origin rejects Desk API:      https://your-device.your-tailnet.ts.net:8443/api/me   -> 404

# 7. Verify repository OSS & secret hygiene locally
npm run lint
```
