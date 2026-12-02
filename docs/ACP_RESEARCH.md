# ACP Research and Smoke Notes

Research date: 2026-07-13.

Primary sources:

- GitHub Docs, "Copilot CLI ACP server":
  https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server
- ACP introduction:
  https://agentclientprotocol.com/get-started/introduction
- ACP TypeScript SDK:
  https://agentclientprotocol.com/libraries/typescript

## Source Findings

- GitHub marks Copilot CLI ACP support as public preview and subject to change.
- Copilot CLI starts an ACP server with `copilot --acp`.
- `stdio` is the recommended mode for IDE-style integrations and is inferred by
  `--acp`; Desk passes `--stdio` explicitly.
- TCP ACP mode exists when `--port` is used, but Desk must never expose raw ACP
  TCP to browsers or the public internet.
- ACP local agents communicate as subprocesses using JSON-RPC over stdio.
- The official TypeScript package is `@agentclientprotocol/sdk`.
- The TypeScript SDK exposes `ClientSideConnection` for clients and
  `AgentSideConnection` for agents, with `ndJsonStream` helpers for stdio.
- GitHub's sample flow is:
  1. spawn `copilot --acp --stdio`;
  2. wrap stdin/stdout with `acp.ndJsonStream`;
  3. create a `ClientSideConnection`;
  4. call `initialize` with `acp.PROTOCOL_VERSION`;
  5. call `newSession` with `cwd` and `mcpServers`;
  6. call `prompt` with a session id and text content;
  7. handle `sessionUpdate` and `requestPermission` callbacks;
  8. clean up the child process.

## Linux Runtime Launch Observation

Command:

```bash
timeout 3s copilot --acp --stdio </dev/null >/dev/null 2>&1
```

Observed inside the Linux development container:

- `copilot` path: `/usr/local/bin/copilot` (bundled in the runtime container at
  `/app/node_modules/.bin/copilot`)
- version verified: `GitHub Copilot CLI 1.0.70`
- process exit status: `0`
- stdout bytes: `0`
- stderr bytes: `0`

Interpretation: the installed CLI enters ACP stdio mode and exits cleanly when
stdin is closed. No tokens, device codes, cookies, or auth files are printed.

## Smoke Client Policy

The smoke client (`scripts/acp-smoke.ts`) must:

- use `@agentclientprotocol/sdk` rather than hand-rolled JSON-RPC;
- spawn `copilot --acp --stdio` only behind a local Node process;
- never use TCP mode;
- log protocol shape and event kinds only;
- redact free-form text before printing or persisting logs;
- deny permission requests by default;
- terminate the child process on success, failure, timeout, or signal.

## SDK Smoke Observation

Command:

```bash
ACP_SMOKE_TIMEOUT_MS=60000 npm run smoke:acp
```

Observed sequence:

1. spawned `copilot --acp --stdio`;
2. `initialize` completed with `protocolVersion: 1`;
3. received `sessionUpdate` kind `available_commands_update`;
4. `newSession` completed and returned keys:
   `configOptions`, `models`, `modes`, `sessionId`;
5. received `sessionUpdate` kind `available_commands_update`;
6. received `sessionUpdate` kind `config_option_update`;
7. received `sessionUpdate` kind `agent_message_chunk`;
8. `prompt` completed with `stopReason: end_turn`;
9. permission request count was `0`.

The smoke client intentionally does not print assistant text content. It prints
only step names, update kinds, result keys, stop reason, and permission count.

