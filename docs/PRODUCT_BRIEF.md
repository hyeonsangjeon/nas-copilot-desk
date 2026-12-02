# Product Brief

## Product

NAS Copilot Desk is a self-hosted, desktop-style web and mobile PWA control
plane for coding agents running on a private Linux server or NAS container.

It replaces the fragile terminal-only mobile SSH/`tmux` workflow with a visual,
security-hardened client while preserving isolated Git worktrees, pre-execution
command approvals, rich diff inspection, and official agent CLI/SDK runtimes.
It does not depend on GitHub Copilot `/remote`, public SSH access, or exposed
container ports.

## Primary Workflows

1. Select an allowlisted project and create or resume an agent session in an
   isolated Git worktree (or direct workspace).
2. Choose among 7 official adapters (`copilot`, `claude`, `codex`,
   `byok-openai`, `byok-anthropic`, `ollama`, `mlx`) using your own official
   CLI login, BYOK API keys, or local loopback inference servers.
3. Send prompts and follow streamed assistant output, reasoning status, tool
   calls, commands, and file changes in one timeline.
4. Approve or deny shell commands, file mutations, and `git push` actions
   through the pre-execution approval firewall without returning to a terminal.
5. Inspect changed files, inline line-numbered diffs, hidden-ref checkpoints,
   and private previews before committing, opening a PR, or merging.
6. Reconnect from desktop or mobile over Tailscale and supervise multiple live
   sessions through Remote Inbox without duplicating agent processes.

## Desktop Experience

- Compact top bar: project, worktree, runtime adapter, model, operating mode,
  connection state, and account controls.
- Left rail: allowlisted projects and grouped sessions (`Needs you`, `Working`,
  `Ready`, `Saved`) with live status and queue indicators.
- Center: conversation and tool-event timeline with a stable bottom composer,
  queue/steer controls, and file uploads.
- Right inspector: Remote Inbox, plan, changed files, inline diff review,
  command output, and session details using tabs.
- Permission requests remain visible and actionable until explicitly resolved.

## Mobile Experience

- Conversation timeline is the primary full-screen surface.
- Projects and sessions live in an independently scrollable overlay drawer with
  touch-sized targets.
- Composer remains reachable above the mobile keyboard and safe area.
- Pre-execution approval requests open as focused sheets displaying risk level
  (`GIT PUSH`, `HIGH-RISK SHELL`, `SHELL`, `FILE WRITE`), exact command, and
  working directory context.
- Diffs, command output, Remote Inbox, Preview Hub, and Review & Ship open as
  focused full-height sheets.
- The installable PWA survives backgrounding, reports reconnect state honestly,
  and supports optional metadata-only Web Push alerts.

## Required States

- Empty project and empty session.
- Starting, connected, streaming, waiting for approval, reconnecting, stopped,
  completed, and failed.
- Backend unavailable, adapter unavailable/unauthenticated, authentication
  expired, and workspace missing.

## Security & Scope Boundaries

- Single trusted operator on a private tailnet, not a public multi-tenant SaaS.
- Official adapters only — no unofficial billing proxies or credential scraping.
- No full IDE/editor replacement.
- No public raw ACP TCP endpoint, public SSH endpoint, Tailscale Funnel, or
  router port forwarding.
- No browser access to Docker control (`/var/run/docker.sock`) or host
  credentials.

## Success Criteria

- A phone can supervise, approve, review, and ship meaningful coding-agent work
  without typing SSH or `tmux` commands.
- The same session can be inspected from desktop and mobile without duplicate
  agent processes.
- Every shell command and `git push` has clear risk classification, visible
  command context, and an explicit operator outcome.
- Disconnecting a browser never orphans an uncontrolled agent process.

