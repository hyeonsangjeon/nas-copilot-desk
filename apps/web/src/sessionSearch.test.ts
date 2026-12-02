import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationTurn } from "./conversation.js";
import { buildSessionSearchIndex, searchSessionEntries } from "./sessionSearch.js";

describe("session search", () => {
  const turns: ConversationTurn[] = [{
    id: "turn-1",
    turnIndex: 1,
    messages: [
      { id: "user-1", role: "user", text: "배포 상태를 확인해줘", eventSeq: 1, turnIndex: 1 },
      { id: "assistant-1", role: "assistant", text: "Production health is green.", streaming: false, eventSeq: 2, turnIndex: 1 },
    ],
    activities: [{
      id: "tool-health",
      type: "tool",
      title: "Check production health",
      detail: "curl /health",
      status: "completed",
      eventSeq: 3,
      turnIndex: 1,
    }],
  }];

  it("indexes messages and visible activity", () => {
    const index = buildSessionSearchIndex(turns);
    assert.deepEqual(index.map((entry) => entry.targetId), ["user-1", "assistant-1", "tool-health"]);
  });

  it("matches Korean and normalized case while returning newest first", () => {
    const index = buildSessionSearchIndex(turns);
    assert.equal(searchSessionEntries(index, "상태")[0]?.targetId, "user-1");
    assert.equal(searchSessionEntries(index, "HEALTH")[0]?.targetId, "tool-health");
  });
});
