import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionActivitySnapshot } from "./types.js";
import {
  groupAttentionSessions,
  markSessionSeen,
  notificationForTransition,
  readDraft,
  readMobilePreferences,
  writeDraft,
  writeMobilePreferences,
} from "./mobileState.js";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

function session(overrides: Partial<SessionActivitySnapshot> = {}): SessionActivitySnapshot {
  return {
    sessionId: "session-1",
    pinned: false,
    projectRoot: "/workspace/project",
    status: "completed",
    settings: { model: "auto", reasoningEffort: "high", longContext: true, permissionMode: "ask" },
    mode: "ask",
    runtime: "copilot",
    runtimeSessionIds: {},
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T01:00:00.000Z",
    memory: { turnCount: 1, retainedTurns: 1, recentFileCount: 1, compactionCount: 0, nativeAutoCompact: { enabled: true, startsAtPercent: 80, pausesAtPercent: 95 } },
    promptQueue: [],
    runnerActive: true,
    promptActive: false,
    ...overrides,
    workspace: overrides.workspace ?? {
      strategy: "direct",
      sourceRoot: overrides.projectRoot ?? "/workspace/project",
      workingRoot: overrides.projectRoot ?? "/workspace/project",
      managed: false,
    },
  };
}

describe("mobile state", () => {
  it("persists drafts and mobile preferences with malformed-storage fallback", () => {
    const storage = memoryStorage();
    writeDraft(storage, "session-1", "keep this thought");
    assert.equal(readDraft(storage, "session-1"), "keep this thought");
    writeDraft(storage, "session-1", "");
    assert.equal(readDraft(storage, "session-1"), "");
    writeMobilePreferences(storage, { notifications: true, keepAwake: true });
    assert.deepEqual(readMobilePreferences(storage), { notifications: true, keepAwake: true });
  });

  it("groups active and attention sessions while clearing seen completion badges", () => {
    const now = Date.parse("2026-07-16T02:00:00.000Z");
    const approval = session({ sessionId: "approval", status: "waiting_for_approval", promptActive: true });
    const working = session({ sessionId: "working", status: "streaming", promptActive: true });
    const completed = session({ sessionId: "done" });
    const first = groupAttentionSessions([approval, working, completed], {}, now);
    assert.deepEqual(first.needsYou.map((item) => item.sessionId), ["approval"]);
    assert.deepEqual(first.working.map((item) => item.sessionId), ["working"]);
    assert.equal(first.unreadCount, 2);
    const storage = memoryStorage();
    const seen = markSessionSeen(storage, {}, completed.sessionId, completed.updatedAt);
    assert.equal(groupAttentionSessions([approval, working, completed], seen, now).unreadCount, 1);
  });

  it("promotes completed agent questions into needs-you until answered", () => {
    const now = Date.parse("2026-07-16T02:00:00.000Z");
    const question = session({
      sessionId: "question",
      latestAgentMessage: "Which route should I use?\n1. Direct workspace\n2. Isolated worktree",
    });
    const grouped = groupAttentionSessions([question], {}, now);

    assert.deepEqual(grouped.needsYou.map((item) => item.sessionId), ["question"]);
    assert.deepEqual(grouped.recentlyDone, []);
    assert.equal(grouped.unreadCount, 1);
  });

  it("keeps recently stopped sessions available for remote resume", () => {
    const now = Date.parse("2026-07-16T02:00:00.000Z");
    const stopped = session({ sessionId: "stopped", status: "stopped", runnerActive: false });
    const grouped = groupAttentionSessions([stopped], {}, now);

    assert.deepEqual(grouped.recentlyDone.map((item) => item.sessionId), ["stopped"]);
    assert.equal(grouped.unreadCount, 0);
  });

  it("notifies only on actionable terminal transitions", () => {
    const working = session({ status: "streaming", promptActive: true });
    const done = session({ status: "completed", promptActive: false });
    assert.equal(notificationForTransition(working, done, "project")?.kind, "completed");
    assert.equal(notificationForTransition(done, done, "project"), undefined);
    assert.equal(notificationForTransition(done, session({ status: "waiting_for_approval" }), "project")?.kind, "approval");
  });
});
