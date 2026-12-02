# Agent Instructions

## Scope

Work only on NAS Copilot Desk. Read `docs/PRODUCT_BRIEF.md`,
`docs/ARCHITECTURE.md`, and `docs/MILESTONES.md` before implementation.

## Product Process

1. Create and review full desktop and mobile visual concepts before building
   the application UI.
2. Validate the official ACP handshake with a minimal smoke client before
   coupling protocol code to the frontend.
3. Keep ACP integration behind a small adapter because GitHub currently marks
   the Copilot CLI ACP server as public preview.
4. Implement in milestone-sized changes with focused tests.

## Security Invariants

- Never commit credentials, tokens, cookies, device codes, or CLI auth files.
- Spawn `copilot --acp --stdio`; never expose raw ACP TCP to a browser or the
  public internet.
- Browser traffic terminates at the Desk backend and requires authentication.
- Initial remote access is private LAN or Tailscale only. Do not add router
  port forwarding.
- Keep Docker control out of the browser-facing application process.
- Treat worktree paths, command output, diffs, and logs as private data.
- Default command approvals to explicit user decisions. Any autonomous mode
  must be visible, scoped to one session, and reversible.

## Implementation Direction

- Frontend: React, Vite, and TypeScript as a responsive PWA.
- Backend: Node.js and TypeScript with HTTP/WebSocket transport.
- ACP client: official `@agentclientprotocol/sdk` where practical.
- Icons: Lucide. Use compact operational UI patterns, not a marketing page.
- Desktop layout: session rail, conversation/tool timeline, and file/diff
  inspector.
- Mobile layout: full-screen timeline, drawer navigation, fixed composer, and
  focused approval/diff sheets.

## Quality Gates

- Test ACP framing, session lifecycle, reconnect behavior, approval routing,
  and process cleanup.
- Verify desktop and mobile layouts in a real browser with screenshots.
- Verify that secrets never appear in client payloads or logs.
- Run formatting, type checks, tests, and a production build before deployment.
