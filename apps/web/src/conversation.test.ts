import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DeskEvent } from "@nas-copilot-desk/core";
import { projectConversation } from "./conversation.js";

describe("projectConversation", () => {
  it("coalesces assistant deltas across tool and approval events", () => {
    const projection = projectConversation([
      event(1, "session.status", { status: "streaming" }),
      event(2, "timeline.user_message", { text: "hello" }),
      event(3, "timeline.agent_text_delta", { text: "First ", messageId: "m1" }),
      event(4, "tool.started", { toolCallId: "read", title: "Read", kind: "read", status: "in_progress" }),
      event(5, "timeline.agent_text_delta", { text: "second ", messageId: "m1" }),
      event(6, "approval.requested", { approvalId: "a1", title: "Run command" }),
      event(7, "timeline.agent_text_delta", { text: "done", messageId: "m1" }),
      event(8, "tool.completed", { toolCallId: "read", status: "completed" }),
      event(9, "approval.resolved", { approvalId: "a1", status: "denied" }),
      event(10, "timeline.agent_text_done", { stopReason: "end_turn" }),
    ]);

    assert.equal(projection.messages.length, 2);
    assert.deepEqual(projection.messages.map((message) => message.role), ["user", "assistant"]);
    assert.equal(projection.messages[1].text, "First second done");
    assert.equal(projection.messages[1].role === "assistant" && projection.messages[1].streaming, false);
    assert.deepEqual(projection.activities.map((activity) => activity.type), ["tool", "approval"]);
    assert.deepEqual(projection.activities.map((activity) => activity.status), ["completed", "denied"]);
  });

  it("keeps one assistant message when messageId changes within a user turn", () => {
    const projection = projectConversation([
      event(1, "timeline.user_message", { text: "hello" }),
      event(2, "timeline.agent_text_delta", { text: "First ", messageId: "m1" }),
      event(3, "tool.started", { toolCallId: "read", title: "Read", kind: "read", status: "in_progress" }),
      event(4, "timeline.agent_text_delta", { text: "second", messageId: "m2" }),
      event(5, "timeline.agent_text_done", { stopReason: "end_turn" }),
    ]);

    const assistantMessages = projection.messages.filter((message) => message.role === "assistant");
    assert.equal(assistantMessages.length, 1);
    assert.equal(assistantMessages[0].text, "First second");
    assert.equal(assistantMessages[0].role === "assistant" && assistantMessages[0].streaming, false);
  });

  it("falls back to one open assistant message when messageId is missing", () => {
    const projection = projectConversation([
      event(1, "timeline.user_message", { text: "turn one" }),
      event(2, "timeline.agent_text_delta", { text: "A" }),
      event(3, "tool.completed", { toolCallId: "tool", status: "completed" }),
      event(4, "timeline.agent_text_delta", { text: "B" }),
      event(5, "timeline.user_message", { text: "turn two" }),
      event(6, "timeline.agent_text_delta", { text: "C" }),
    ]);

    assert.equal(projection.messages.length, 4);
    assert.equal(projection.messages[1].text, "AB");
    assert.equal(projection.messages[3].text, "C");
    assert.equal(projection.messages[1].role === "assistant" && projection.messages[1].streaming, false);
    assert.equal(projection.messages[3].role === "assistant" && projection.messages[3].streaming, true);
  });

  it("hides raw status and text_done events", () => {
    const projection = projectConversation([
      event(1, "session.status", { status: "connected" }),
      event(2, "timeline.agent_text_done", { stopReason: "end_turn" }),
    ]);

    assert.deepEqual(projection.messages, []);
    assert.deepEqual(projection.activities, []);
  });

  it("keeps reasoning and tool output text out of compact activity", () => {
    const projection = projectConversation([
      event(1, "timeline.reasoning", { status: "active", text: "private reasoning" }),
      event(2, "tool.output_delta", { toolCallId: "tool", text: "terminal output" }),
      event(3, "plan.updated", { entries: [{ title: "Plan item" }] }),
    ]);

    assert.deepEqual(projection.messages, []);
    assert.deepEqual(projection.activities.map((activity) => activity.type), ["plan"]);
    assert.equal(JSON.stringify(projection).includes("private reasoning"), false);
    assert.equal(JSON.stringify(projection).includes("terminal output"), false);
  });

  it("orders coalesced activity by latest event sequence", () => {
    const projection = projectConversation([
      event(1, "tool.started", { toolCallId: "old", title: "Old", status: "in_progress" }),
      event(2, "plan.updated", { entries: [{ title: "Plan item" }] }),
      event(3, "tool.completed", { toolCallId: "old", status: "completed" }),
    ]);

    assert.deepEqual(projection.activities.map((activity) => activity.type), ["plan", "tool"]);
    assert.deepEqual(projection.activities.map((activity) => activity.eventSeq), [2, 3]);
  });

  it("groups activity beneath the user turn that started it", () => {
    const projection = projectConversation([
      event(1, "timeline.user_message", { text: "turn one" }),
      event(2, "tool.started", { toolCallId: "first-tool", title: "First tool", status: "in_progress" }),
      event(3, "timeline.agent_text_delta", { text: "Working", messageId: "m1" }),
      event(4, "timeline.user_message", { text: "turn two" }),
      event(5, "tool.completed", { toolCallId: "first-tool", title: "First tool", status: "completed" }),
      event(6, "tool.started", { toolCallId: "second-tool", title: "Second tool", status: "in_progress" }),
    ]);

    assert.equal(projection.turns.length, 2);
    assert.deepEqual(projection.turns.map((turn) => turn.messages[0]?.text), ["turn one", "turn two"]);
    assert.deepEqual(projection.turns[0].activities.map((activity) => activity.title), ["First tool"]);
    assert.deepEqual(projection.turns[0].activities.map((activity) => activity.status), ["completed"]);
    assert.deepEqual(projection.turns[1].activities.map((activity) => activity.title), ["Second tool"]);
    assert.equal(projection.turns[0].activities[0].turnIndex, 1);
    assert.equal(projection.turns[1].activities[0].turnIndex, 2);
  });

  it("keeps pre-turn activity in an initial work log", () => {
    const projection = projectConversation([
      event(1, "memory.fallback_used", { retainedTurns: 2, recentFiles: 1 }),
      event(2, "timeline.user_message", { text: "hello" }),
    ]);

    assert.deepEqual(projection.turns.map((turn) => turn.id), ["turn-initial", "turn-1"]);
    assert.deepEqual(projection.turns[0].activities.map((activity) => activity.type), ["memory"]);
    assert.deepEqual(projection.turns[1].messages.map((message) => message.text), ["hello"]);
  });

  it("projects recovery and native compaction as compact memory activity", () => {
    const projection = projectConversation([
      event(1, "memory.fallback_used", { retainedTurns: 3, recentFiles: 2 }),
      event(2, "memory.compaction_started", { runtime: "claude" }),
      event(3, "session.status", { status: "streaming" }),
      event(4, "memory.compacted", { runtime: "claude", compactionCount: 1, compactedAt: "2026-07-14T04:00:04.000Z" }),
    ]);

    assert.deepEqual(projection.activities.map((activity) => activity.type), ["memory", "memory"]);
    assert.deepEqual(projection.activities.map((activity) => activity.title), ["Session memory restored", "Context compacted"]);
    assert.equal(projection.activities[0].detail, "3 turns · 2 files");
    assert.equal(projection.activities[1].status, "completed");
    assert.equal(projection.activities[1].detail, "Claude Code native compaction");
    assert.equal(projection.activities[1].eventSeq, 4);
  });

  it("shows an agent handoff without creating a fake chat turn", () => {
    const projection = projectConversation([
      event(1, "timeline.user_message", { text: "Continue this work" }),
      event(2, "timeline.agent_text_delta", { text: "Done" }),
      event(3, "timeline.agent_text_done", { stopReason: "end_turn" }),
      event(4, "session.runtime_changed", {
        from: "copilot",
        to: "claude",
        contextTransfer: "bounded_memory",
      }),
      event(5, "session.runtime_changed", {
        from: "claude",
        to: "codex",
        contextTransfer: "bounded_memory",
      }),
    ]);

    assert.equal(projection.turns.length, 1);
    assert.equal(projection.activities[0]?.type, "handoff");
    assert.equal(projection.activities[0]?.detail, "Copilot -> Claude Code");
    assert.equal(projection.activities[1]?.detail, "Claude Code -> Codex CLI");
    assert.match(projection.activities[0]?.details?.[0]?.value ?? "", /Recent conversation/);
  });
});

function event(seq: number, type: string, payload: unknown): DeskEvent {
  return {
    seq,
    type,
    payload,
    sessionId: "s1",
    emittedAt: "2026-07-13T00:00:00.000Z",
  };
}
