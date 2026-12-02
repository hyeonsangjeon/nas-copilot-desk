import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationProjection } from "./conversation.js";
import { createSessionMarkdown, sessionExportFilename } from "./sessionExport.js";
import type { SessionSnapshot } from "./types.js";

describe("session export", () => {
  const session = {
    sessionId: "session-123",
    pinned: false,
    projectRoot: "/workspaces/demo",
    workspace: {
      strategy: "direct",
      sourceRoot: "/workspaces/demo",
      workingRoot: "/workspaces/demo",
      managed: false,
    },
    status: "completed",
    events: [],
    settings: { model: "claude-sonnet-4.5", reasoningEffort: "max", longContext: true, permissionMode: "ask" },
    mode: "ask",
    runtime: "copilot",
    runtimeSessionIds: {},
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T01:00:00.000Z",
    memory: { turnCount: 1, retainedTurns: 1, recentFileCount: 0, compactionCount: 0, nativeAutoCompact: { enabled: true, startsAtPercent: 80, pausesAtPercent: 95 } },
    promptQueue: [],
    runnerActive: false,
    promptActive: false,
  } satisfies SessionSnapshot;
  const conversation = {
    messages: [{ id: "user-1", role: "user", text: "Run tests", eventSeq: 1, turnIndex: 1 }],
    activities: [{ id: "tool-1", type: "tool", title: "npm test", status: "completed", eventSeq: 2, turnIndex: 1 }],
    turns: [{
      id: "turn-1",
      turnIndex: 1,
      messages: [{ id: "user-1", role: "user", text: "Run tests", eventSeq: 1, turnIndex: 1 }],
      activities: [{ id: "tool-1", type: "tool", title: "npm test", status: "completed", eventSeq: 2, turnIndex: 1 }],
    }],
  } satisfies ConversationProjection;

  it("exports metadata, messages, and work log", () => {
    const markdown = createSessionMarkdown({ title: "Mobile V4", projectLabel: "demo", modelLabel: "Claude Sonnet 4.5", session, conversation });
    assert.match(markdown, /^# Mobile V4/m);
    assert.match(markdown, /#### You\n\nRun tests/);
    assert.match(markdown, /- npm test \[completed\]/);
  });

  it("creates a filesystem-safe dated name", () => {
    assert.equal(sessionExportFilename("V4: remote / mobile", session.updatedAt), "V4 remote mobile-2026-07-16.md");
  });
});
