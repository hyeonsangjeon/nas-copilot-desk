# Internal Event Model

The Desk backend owns protocol details for all 7 official adapters (Copilot ACP,
Claude Code, Codex CLI, OpenAI/Anthropic BYOK, and local Ollama/MLX). Browser
clients receive stable Desk events with sequence numbers and redacted payloads,
keeping upstream protocol churn confined to the adapter layer.

## Package Structure

```text
nas-copilot-desk/
  apps/
    web/              React/Vite PWA
    server/           Node HTTP/WebSocket backend, auth, firewall, SSRF guard & adapters
  packages/
    acp-adapter/      Copilot ACP stdio client and runner interface
    core/             Shared types, event model, risk classification & redaction
  deploy/
    tailscale-serve.template.json   Tailnet-only Serve configuration template
  scripts/
    acp-smoke.ts            Manual ACP stdio protocol smoke client
    check-oss-hygiene.mjs   Zero-dependency OSS hygiene & secret scanner
    release-public.sh       Allowlist 1-commit public release exporter
  docs/
    assets/           Sanitized workbench screenshots and mobile approval GIF
```

## Desk Session State

```ts
type DeskSessionStatus =
  | "starting"
  | "connected"
  | "streaming"
  | "waiting_for_approval"
  | "reconnecting"
  | "stopped"
  | "completed"
  | "failed";
```

## Desk Event Envelope

```ts
interface DeskEvent<TType extends string, TPayload> {
  seq: number;
  sessionId: string;
  emittedAt: string;
  type: TType;
  payload: TPayload;
}
```

Sequence numbers are monotonically increasing per Desk session. WebSocket
clients use them for replay and reconnect.

## Event Types

- `session.status`: lifecycle state, connection health, and stop reason.
- `session.title`: generated or user-edited title.
- `timeline.user_message`: user-authored prompt content and operating mode.
- `timeline.agent_text_delta`: streamed assistant Markdown text.
- `timeline.agent_text_done`: assistant message boundary.
- `timeline.reasoning`: summarized reasoning/status label only.
- `tool.started`: normalized tool call metadata (`toolCallId`, `title`, `kind`, `status`, `path`).
- `tool.output_delta`: redacted command/tool output chunk.
- `tool.completed`: exit status and completion state.
- `plan.updated`: ordered agent plan entries and statuses.
- `approval.requested`: command/path/tool request requiring an explicit decision,
  including pre-execution risk classification (`riskLevel`, `riskCategory`,
  `riskLabel`, `isGitPush`, `command`, `cwd`, and structured `options`).
- `approval.resolved`: `approved`, `denied`, `cancelled`, `timed_out`, or
  `superseded` outcome.
- `queue.prompt_added`: queued follow-up prompt payload.
- `queue.prompt_changed`: queue transition (`started`, `prioritized`, `removed`,
  or `steering`).
- `files.changed`: changed-file summary (`added`, `modified`, `deleted`), never
  arbitrary host path listings.
- `memory.updated`: transcript-free session memory counts and compaction metadata.
- `memory.fallback_used`: bounded same-session memory supplied after native
  session resume was unavailable or across an adapter handoff.
- `memory.compaction_started`, `memory.compacted`, and
  `memory.compaction_failed`: lifecycle for native context compaction.
- `diff.updated`: sanitized diff metadata and patch text for allowed worktrees.
- `error.reported`: user-safe error with internal correlation id.
- `audit.recorded`: non-secret security and process lifecycle event.

## Approval State & Risk Classification

```ts
type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "cancelled"
  | "timed_out"
  | "superseded";

type ApprovalRiskCategory = "git_push" | "shell" | "file_write" | "other";
type ApprovalRiskLevel = "high" | "medium" | "low";
```

Only one resolution is accepted per approval id. The backend classifies every
request via `classifyApprovalRisk()` (`GIT PUSH`, `HIGH-RISK SHELL`, `SHELL`,
`FILE WRITE`, `TOOL`), enforces `DESK_ALWAYS_APPROVE_GIT_PUSH=1` even in scoped
`yolo` mode, and records the operator decision before forwarding it to the
active adapter.

## Redaction Rules

- Never forward environment dumps, auth files, cookies, tokens, API keys,
  device codes, or secret-looking key/value pairs to the browser.
- Normalize paths only after verifying they are beneath an allowed project root.
- Treat command output and diffs as private to the authenticated operator.
- Logs may include event type, session id, sequence number, duration, byte
  counts, and redaction counts; logs must not include raw secrets.

