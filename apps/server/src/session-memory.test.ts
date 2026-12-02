import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DeskEvent } from "@nas-copilot-desk/core";
import {
  captureLatestMemoryTurn,
  createSessionMemory,
  markMemoryCompacted,
  noteMemoryTurnStarted,
  sessionMemoryView,
  validateSessionMemory,
  withSessionMemory,
} from "./session-memory.js";

describe("session memory", () => {
  it("captures bounded conversation continuity, files, and plans", () => {
    const events = [
      event(1, "timeline.user_message", { text: "Build the picker" }),
      event(2, "timeline.agent_text_delta", { text: "I added the project " }),
      event(3, "timeline.agent_text_delta", { text: "picker." }),
      event(4, "files.changed", { files: [{ path: "apps/web/src/App.tsx" }] }),
      event(5, "plan.updated", { entries: [{ title: "Verify mobile", status: "pending" }] }),
    ];
    const memory = createSessionMemory(events);
    assert.equal(memory.turnCount, 1);
    assert.deepEqual(memory.recentTurns, [{
      sourceSeq: 1,
      user: "Build the picker",
      assistant: "I added the project picker.",
      completedAt: events[4].emittedAt,
    }]);
    assert.deepEqual(memory.recentFiles, ["apps/web/src/App.tsx"]);
    assert.deepEqual(memory.plan, [{ title: "Verify mobile", status: "pending" }]);
  });

  it("updates one in-flight turn without duplicating it", () => {
    let memory = noteMemoryTurnStarted(createSessionMemory());
    const events = [
      event(1, "timeline.user_message", { text: "Continue" }),
      event(2, "timeline.agent_text_delta", { text: "Working" }),
    ];
    memory = captureLatestMemoryTurn(memory, events);
    memory = captureLatestMemoryTurn(memory, [...events, event(3, "timeline.agent_text_delta", { text: " now" })]);
    assert.equal(memory.turnCount, 1);
    assert.equal(memory.recentTurns.length, 1);
    assert.equal(memory.recentTurns[0].assistant, "Working now");
  });

  it("builds a recovery prompt and exposes metadata without transcript text", () => {
    const memory = markMemoryCompacted(createSessionMemory([
      event(1, "timeline.user_message", { text: "Remember auth" }),
      event(2, "timeline.agent_text_delta", { text: "OAuth is complete." }),
    ]), "2026-07-14T04:00:00.000Z");
    const prompt = withSessionMemory("Continue", memory);
    assert.match(prompt, /bounded historical context/);
    assert.match(prompt, /Remember auth/);
    assert.match(prompt, /Current user request:\n\nContinue/);
    assert.deepEqual(sessionMemoryView(memory), {
      turnCount: 1,
      retainedTurns: 1,
      recentFileCount: 0,
      compactionCount: 1,
      lastCompactedAt: "2026-07-14T04:00:00.000Z",
      fallbackUsedAt: undefined,
      nativeAutoCompact: { enabled: true, startsAtPercent: 80, pausesAtPercent: 95 },
    });
  });

  it("migrates missing memory from stored events and rejects malformed memory", () => {
    const events = [event(1, "timeline.user_message", { text: "Hello" })];
    assert.equal(validateSessionMemory(undefined, events).turnCount, 1);
    assert.throws(() => validateSessionMemory({ version: 1, turnCount: -1 }, events), /Stored session memory/);
  });
});

function event(seq: number, type: string, payload: unknown): DeskEvent {
  return {
    seq,
    type,
    payload,
    sessionId: "session-1",
    emittedAt: `2026-07-14T04:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}
