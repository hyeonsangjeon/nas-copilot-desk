import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DeskEvent, DeskSessionStatus } from "@nas-copilot-desk/core";
import { activeActivityLabel, isActiveStatus, terminalSessionNotice, turnStatusPresentation } from "./sessionUi.js";

describe("session UI helpers", () => {
  it("shows active progress labels before ACP activity exists", () => {
    assert.equal(activeActivityLabel("starting"), "Starting Copilot");
    assert.equal(activeActivityLabel("connected"), "Starting Copilot");
    assert.equal(activeActivityLabel("connected", "Claude Code"), "Starting Claude Code");
    assert.equal(activeActivityLabel("streaming"), "Thinking");
    assert.equal(activeActivityLabel("waiting_for_approval"), "Waiting for approval");
    assert.equal(activeActivityLabel("stopped"), undefined);
    assert.equal(isActiveStatus("connected"), true);
    assert.equal(isActiveStatus("stopped"), false);
  });

  it("renders content-free terminal notices for timeout and user cancel", () => {
    assert.deepEqual(
      terminalSessionNotice([statusEvent(1, "stopped", "prompt_timeout")]),
      {
        tone: "warning",
        message: "Copilot timed out before replying. Try lower reasoning or turn off Long context.",
      },
    );
    assert.deepEqual(terminalSessionNotice([statusEvent(1, "stopped", "cancelled")]), {
      tone: "info",
      message: "Turn stopped.",
    });
    assert.equal(terminalSessionNotice([statusEvent(1, "completed", "end_turn")]), undefined);
  });

  it("makes working, choice, and completed states explicit", () => {
    assert.deepEqual(turnStatusPresentation("streaming", true, 2), {
      tone: "active",
      label: "Working",
      detail: "You can keep sending messages to the queue · 2 queued.",
    });
    assert.equal(turnStatusPresentation("waiting_for_approval", true, 0).label, "Needs your choice");
    assert.equal(turnStatusPresentation("connected", false, 0, "Claude Code").detail, "Claude Code is connected.");
    assert.deepEqual(turnStatusPresentation("completed", false, 0), {
      tone: "ready",
      label: "Completed",
      detail: "Ready for your next message.",
    });
  });
});

function statusEvent(seq: number, status: DeskSessionStatus, reason: string): DeskEvent {
  return {
    seq,
    type: "session.status",
    payload: { status, reason },
    sessionId: "s1",
    emittedAt: "2026-07-14T00:00:00.000Z",
  };
}
