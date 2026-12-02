# Milestones

## M0: Contract and Concept

- Lock product scope, runtime boundary, and threat model.
- Define desktop and mobile visual layout concepts and operational UI density.
- Define the internal session/event model and approval states.

## M1: ACP Vertical Slice

- Validate `copilot --acp --stdio` on a Linux runtime host.
- Implement handshake, prompt streaming, cancellation, and process cleanup.
- Add protocol fixtures and adapter tests.

## M2: Desktop MVP

- Scaffold React/Vite frontend and Node/TypeScript backend.
- Implement project/session navigation, timeline, composer, status, and basic
  approval flow.
- Add plan, changed-file, diff, and command-output inspector views.

## M3: Mobile and PWA

- Implement responsive drawer, mobile composer, approval actions, and focused
  diff/output sheets.
- Add installable PWA metadata, reconnect UX, and background recovery.
- Verify phone and tablet viewports with screenshots.

## M4: Continuity and Hardening

- Persist session metadata and sequenced event history.
- Add reconnect, duplicate-client arbitration, crash recovery, audit events,
  and log redaction.
- Add application authentication and project allowlisting.

## M5: Hardened Container Deployment

- Build and deploy the hardened non-root container on a private Linux / NAS host.
- Add health checks, bounded resources, persistent bind mounts, backup notes,
  and upgrade/rollback steps.
- Verify access over Tailscale Serve without public router forwarding.

## V5: Remote Development Control Plane

- Replace JSON continuity storage with bounded SQLite/WAL and one-time legacy
  migration.
- Create automatic per-session Git worktrees with explicit Auto, Isolated, and
  Direct strategies plus guarded cleanup.
- Add a separate-origin Preview Hub for allowlisted loopback services,
  WebSocket/HMR, and safe build artifacts.
- Add metadata-only Web Push for approval, completion, and failure alerts when
  the installed PWA is closed.
- Add Review & Ship for fixed-argv commit, push, pull request, checks, and
  confirmation-gated merge from managed isolated worktrees.
- Verify desktop and 390 x 844 mobile layouts, interaction flows, console logs,
  unit/integration tests, production build, and dependency audit.

## V6: Session-First Mobile Navigation

- Split project folders, workspace controls, and saved sessions into bounded
  layout regions so one long list cannot starve another.
- Give project and session lists independent touch scrolling while preserving
  fixed section controls and the selected-session state.
- Expand the phone drawer and session touch targets, then compact low-priority
  storage and workspace metadata to return useful space to session switching.
- Verify phone and desktop layouts with real rendered screenshots, interaction
  checks, console inspection, tests, and the production build.

## V7: Agent Control Center

- Inventory installed Copilot Plugins, Skills, and MCP servers from the live CLI.
- Surface Copilot CLI status in the main toolbar and support persistent,
  non-root updates from the shared user runtime.
- Enable native repository memory and persist explicit project notes across sessions.
- Add branch-preserving Git checkpoints with an automatic pre-restore snapshot.
- Turn the Git diff into an inline, line-numbered feedback loop for the agent.
- Keep every new control usable as a full-height mobile sheet and a compact desktop dialog.

## V8: Remote Inbox

- Promote cross-session approvals, failures, agent questions, active work, and
  recent completions into one remote-operator inbox.
- Keep the inbox docked in the desktop inspector and reuse it as a full-height
  mobile sheet.
- Resolve structured approval options and numbered agent choices without
  switching away from the current session.
- Group the saved session rail by Needs you, Working, Ready, and Saved state.
- Send only a bounded latest-agent summary in fleet activity snapshots; keep
  full transcripts scoped to the selected session.
- Verify 1440 x 1000 desktop and 390 x 844 mobile layouts, inline approval
  behavior, responsive bounds, and browser console output.

## V9: Remote Operations

- Add free-text replies to every Remote Inbox session without changing the
  operator's selected project or conversation.
- Make Queue and Steer now separate, explicit actions: Queue preserves the
  current turn; Steer cancels it and promotes the new instruction.
- Expose bounded per-session queues in the fleet view with prioritize, steer,
  and remove controls.
- Resume recently stopped and failed sessions by sending a new message, while
  keeping completed work available for follow-up.
- Persist each inbox reply draft locally until successful delivery.
- Keep the new controls touch-sized and width-bounded in the existing mobile
  sheet, with no new public listener or browser-to-ACP connection.

## V10: Official Multi-Adapter Control Plane & Open-Source Hardening

- Support 7 official, provider-isolated adapters: Copilot CLI (ACP), Claude
  Code (`@anthropic-ai/claude-agent-sdk`), Codex CLI (`codex exec --json`),
  BYOK OpenAI-compatible HTTPS, BYOK Anthropic-compatible HTTPS, local Ollama,
  and local Apple Silicon MLX.
- Enforce default-on `DESK_ALWAYS_APPROVE_GIT_PUSH=1` and structured risk
  classification (`GIT PUSH`, `HIGH-RISK SHELL`, `SHELL`, `FILE WRITE`) in the
  pre-execution approval firewall — even when a session runs in scoped YOLO mode.
- Add a DNS-rebinding-safe SSRF guard pinning validated loopback IPs for local
  Ollama/MLX adapters and enforcing HTTPS + public IP pinning for BYOK adapters.
- Ship a portable non-root multi-stage `Dockerfile`, hardened
  `docker-compose.yml` (`cap_drop: [ALL]`, read-only rootfs, zero TCP ports,
  zero Docker socket), `deploy/tailscale-serve.template.json`, and
  `docs/SELF_HOSTING.md` covering generic Linux and Synology DSM.
- Add zero-dependency CI hygiene verification (`scripts/check-oss-hygiene.mjs`),
  GitHub Actions CI (`.github/workflows/ci.yml`), allowlist squash release
  export (`scripts/release-public.sh`), bilingual EN/KO flagship READMEs, and
  sanitized visual walkthrough assets.

