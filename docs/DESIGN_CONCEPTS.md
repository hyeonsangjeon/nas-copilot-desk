# Design Concepts & Visual Surfaces

Sanitized visual captures of the implemented **NAS Copilot Desk** operational
surfaces using generic `/workspaces/demo-app` fixtures.

## Mobile Pre-Execution Approval Flow

![Mobile PWA Pre-Execution Approval Firewall Demo](assets/mobile-approval-demo.gif)

End-to-end phone workflow showing an agent session pausing at the pre-execution
approval firewall (`GIT PUSH` / high-risk shell inspection), explicit human
approval on a mobile viewport (`390x844`), and live timeline continuation without
SSH or `tmux`.

## Desktop Workbench

![Desktop workbench](assets/desktop-workbench.png)

Purpose: desktop browser/PWA workbench for a trusted operator supervising
multi-adapter coding agent sessions inside isolated Git worktrees.

Key elements:

- Compact top bar with project, worktree, adapter runtime, model, mode,
  connection state, and account controls.
- Left rail for allowlisted projects and status-grouped sessions (`Needs you`,
  `Working`, `Ready`, `Saved`).
- Center timeline for user prompts, streamed assistant output, reasoning status,
  tool calls, command rows, and inline pre-execution approval controls.
- Stable bottom composer with Queue / Steer controls, attachments, and send
  actions.
- Right inspector with Remote Inbox, Plan, Changes, inline Diff review, Output,
  and Session details.
- Permission requests remain visible in the timeline and Remote Inbox until
  explicitly resolved.

## Mobile Approval Firewall

![Mobile pre-execution approval firewall](assets/mobile-firewall.png)

Purpose: phone-first PWA surface for supervising, approving, or halting agent
commands from anywhere on your private tailnet without SSH or `tmux`.

Key elements:

- Top app bar with overlay drawer toggle, session identity, connection state,
  and sheet controls.
- Full-screen conversation and tool timeline as the primary surface.
- Projects and sessions behind an independently scrollable overlay drawer with
  generous touch targets.
- Pre-execution approval sheet highlighting risk classification (`GIT PUSH`,
  `HIGH-RISK SHELL`, `SHELL`, `FILE WRITE`), exact command, working directory,
  and explicit Approve/Deny actions.
- Composer fixed above the mobile safe area.
- Diffs, Remote Inbox, Preview Hub, and Review & Ship reachable through focused
  full-height sheets.

## Design System Direction

- **Product type:** compact operational software, not a marketing page.
- **Layout model:** app shell with top bar, rail/overlay drawer, timeline,
  composer, and inspector/sheets.
- **Radius:** 8px or less for controls, panels, and sheets.
- **Icons:** Lucide outline icons with consistent stroke weight and optical size.
- **Typography:** crisp sans-serif UI typography, monospace command/diff views,
  deliberate small-label hierarchy, and accessible touch targets on mobile.
- **Color system:** dark neutral foundation with clear, restrained semantic
  state accents for connected, waiting for approval, high-risk `GIT PUSH` /
  destructive warnings, failed, modified, and selected states.
- **Container rules:** avoid nested card stacks; favor rails, tabs, rows,
  panels, sheets, and compact tables.
- **Motion:** subtle reconnect/status transitions and sheet/drawer movement only.


