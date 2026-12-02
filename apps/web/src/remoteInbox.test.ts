import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { QueuedPrompt } from "@nas-copilot-desk/core";
import type { SessionActivitySnapshot } from "./types.js";
import { addedQueuedPrompt, inboxSendLabel, inboxSessionState } from "./remoteInbox.js";

function session(overrides: Partial<SessionActivitySnapshot> = {}): SessionActivitySnapshot {
  return {
    sessionId: "session-1",
    pinned: false,
    projectRoot: "/workspace/project",
    workspace: {
      strategy: "direct",
      sourceRoot: "/workspace/project",
      workingRoot: "/workspace/project",
      managed: false,
    },
    status: "completed",
    settings: { model: "auto", reasoningEffort: "high", longContext: true, permissionMode: "ask" },
    mode: "ask",
    runtime: "copilot",
    runtimeSessionIds: {},
    createdAt: "2026-08-13T00:00:00.000Z",
    updatedAt: "2026-08-13T00:01:00.000Z",
    memory: {
      turnCount: 1,
      retainedTurns: 1,
      recentFileCount: 0,
      compactionCount: 0,
      nativeAutoCompact: { enabled: true, startsAtPercent: 80, pausesAtPercent: 95 },
    },
    promptQueue: [],
    runnerActive: true,
    promptActive: false,
    ...overrides,
  };
}

function queued(queueId: string): QueuedPrompt {
  return { queueId, text: `message ${queueId}`, mode: "ask", createdAt: "2026-08-13T00:00:00.000Z" };
}

describe("remote inbox operations", () => {
  it("distinguishes active, resumable, and ready sessions", () => {
    assert.equal(inboxSessionState(session({ status: "waiting_for_approval" })), "busy");
    assert.equal(inboxSessionState(session({ status: "completed", promptActive: true })), "busy");
    assert.equal(inboxSessionState(session({ status: "failed", runnerActive: false })), "resume");
    assert.equal(inboxSessionState(session({ status: "stopped", runnerActive: false })), "resume");
    assert.equal(inboxSessionState(session()), "ready");
  });

  it("uses action copy that matches what the next message will do", () => {
    assert.equal(inboxSendLabel("busy"), "Queue");
    assert.equal(inboxSendLabel("resume"), "Resume");
    assert.equal(inboxSendLabel("ready"), "Send now");
  });

  it("finds only the prompt added by the latest send", () => {
    const first = queued("q1");
    const second = queued("q2");
    assert.equal(addedQueuedPrompt([first], [first, second])?.queueId, "q2");
    assert.equal(addedQueuedPrompt([first], [first]), undefined);
  });
});
