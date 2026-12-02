# Remote Operator UX Research

This note records the product patterns considered for the V8 Remote Inbox and
the V9 remote-operations pass.
The goal is not feature parity with every client. NAS Copilot Desk should make
private, long-running NAS sessions easy to supervise from a phone.

## Compared Products

| Product | Useful remote patterns | Desk decision |
| --- | --- | --- |
| [Happier](https://github.com/happier-dev/happier) | Global inbox, pending-message queue, steering, session handoff, files, Git, terminal, attachments, skills, MCP | Adopt a global attention inbox and direct replies. Keep Desk's existing queue and steer controls. |
| [CDesktop](https://github.com/cdesktop-ai/cdesktop) | Parallel agents, session sidebar, plans, files, terminal, diffs, previews, worktrees, PR flow, responsive phone layout | Keep the three-pane desktop layout and existing Preview/Review/Ship surfaces. Group sessions by operational state. |
| [copilot-mobile](https://github.com/eggboy/copilot-mobile) | Persistent terminal session, Mosh reconnection, mobile approvals, streaming tool calls and diffs | Desk already has durable ACP sessions and richer web state. Retain Tailscale plus authenticated Web/PWA instead of exposing a terminal transport. |
| [Codex app](https://openai.com/index/introducing-the-codex-app/) | Parallel tasks, worktrees, diff review, skills, automations | Keep isolation and review as first-class workflows. Prioritize intervention over adding another task dashboard. |
| [Codex remote](https://openai.com/index/work-with-codex-from-anywhere/) | All threads, approvals, model changes, screenshots, terminal, diffs, tests, project context | Adopt the same "step in when it matters" principle for the phone experience. |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli) | Session history, remote control, plugins, skills, extensions, specialized agents | Continue using ACP as the supervised runtime and expose CLI/plugin maintenance through Agent Tools. |
| [amux](https://github.com/mixpeek/amux) | Multi-session worker control, direct session messaging, recovery, durable state, mobile PWA | Keep Desk ACP-native and add cross-session messaging and queue control inside the existing inbox. |

## V8 Product Decisions

- Dock Remote Inbox in the desktop inspector and open the same content as a
  full-height mobile sheet.
- Separate `Needs you`, `Working`, and `Done` instead of presenting one mixed
  notification list.
- Resolve structured permission options in place. Never invent or auto-select
  an approval response.
- Detect only short numbered agent questions that pass the existing
  quick-choice heuristics, then send the selected response to that session.
- Group the session rail as `Needs you`, `Working`, `Ready`, and `Saved`.
- Broadcast only a redacted, 2,400-character latest-agent summary in fleet
  activity. Full event history remains scoped to the selected session.

## V9 Product Decisions

- Add free-text replies in place. Opening or messaging another session must not
  replace the conversation currently visible in the main pane.
- Use `Queue` as the safe default for a live turn. It preserves current work
  and appends the message to that session's durable queue.
- Offer `Steer now` only as a separate, amber action. It promotes the new
  message, cancels the active ACP turn, and keeps the Copilot process alive.
- Show the first three queued messages with explicit prioritize, steer, and
  remove controls; keep larger queues bounded and summarized.
- Treat a message to stopped or failed work as a resume operation. Keep stopped
  sessions in the Recent tab for 24 hours so recovery is reachable on mobile.
- Persist reply drafts per session in the same bounded local draft store as the
  main composer, and clear a draft only after the server confirms delivery.

## Deferred

- A full cross-session terminal and file browser: existing Preview, Changes,
  Output, and session views cover the immediate NAS workflow.
- Automatic approval policy learning: YOLO remains an explicit per-session
  operator setting.
- Public internet exposure: production remains Tailscale plus GitHub identity,
  with no raw ACP or Docker socket exposed to the browser.
