import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEventSequencer } from "@nas-copilot-desk/core";
import {
  AcpResumeTimeoutError,
  createCopilotLaunchArgs,
  createCompactCommand,
  describePermissionRequest,
  normalizeAcpSessionUpdate,
  startOrResumeAcpSession,
  truncateToolOutput,
  type AcpSessionConnection,
} from "./index.js";

describe("ACP adapter normalization", () => {
  it("maps text chunks to stable Desk timeline events", () => {
    const sequencer = createEventSequencer(
      "session-1",
      () => new Date("2026-07-13T05:00:00.000Z"),
    );

    const event = normalizeAcpSessionUpdate(
      {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "hello token=ghp_123456789012345678901234",
        },
      },
      sequencer.next,
    );

    assert.deepEqual(event, {
      seq: 1,
      sessionId: "session-1",
      emittedAt: "2026-07-13T05:00:00.000Z",
        type: "timeline.agent_text_delta",
        payload: {
          text: "hello token=[redacted-token]",
          messageId: undefined,
        },
      });
  });

  it("summarizes permission requests without trusting raw input", () => {
    assert.deepEqual(
      describePermissionRequest({
        toolCall: {
          title: "Run command",
          rawInput: {
            command: "echo secret=abc",
          },
        },
      }),
      {
        title: "Run command",
        command: "echo secret=[redacted]",
        cwd: undefined,
        risk: "Requires explicit operator approval before the ACP adapter continues.",
        options: [],
      },
    );
  });

  it("does not expose raw reasoning text", () => {
    const sequencer = createEventSequencer("session-1");
    const event = normalizeAcpSessionUpdate(
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "private reasoning" },
      },
      sequencer.next,
    );

    assert.equal(event?.type, "timeline.reasoning");
    assert.deepEqual(event?.payload, { status: "active" });
  });

  it("builds Copilot launch args from validated session settings", () => {
    assert.deepEqual(
      createCopilotLaunchArgs({
        model: "claude-opus-4.5",
        reasoningEffort: "max",
        longContext: true,
        permissionMode: "yolo",
      }),
      [
        "--model",
        "claude-opus-4.5",
        "--reasoning-effort",
        "max",
        "--context",
        "long_context",
        "--enable-memory",
        "--allow-all",
        "--mode",
        "interactive",
        "--no-auto-update",
        "--acp",
        "--stdio",
      ],
    );
    assert.throws(
      () =>
        createCopilotLaunchArgs({
          model: "--not-a-model" as never,
          reasoningEffort: "max",
          longContext: true,
          permissionMode: "ask",
        }),
      /model/,
    );
    assert.ok(createCopilotLaunchArgs({
      model: "claude-opus-4.5",
      reasoningEffort: "max",
      longContext: true,
      permissionMode: "ask",
    }, "goal").includes("autopilot"));
  });

  it("truncates oversized tool output with an explicit marker", () => {
    const output = truncateToolOutput("x".repeat(5_000));
    assert.ok(output.length < 4_100);
    assert.match(output, /\[truncated tool output\]$/);
  });

  it("builds the supported ACP compact slash command", () => {
    assert.equal(createCompactCommand(), "/compact");
    assert.equal(createCompactCommand("  focus on auth  "), "/compact focus on auth");
  });

  it("reports resume metadata for no previous ACP session id", async () => {
    const connection = fakeResumeConnection();
    const result = await startOrResumeAcpSession(connection, { agentCapabilities: { loadSession: true } }, undefined, "/workspace", undefined, () => undefined);

    assert.deepEqual(result, {
      sessionResponse: { sessionId: "new-session" },
      resumeAttempted: false,
      contextResumed: false,
      resumeStatus: "none",
    });
    assert.deepEqual(connection.calls, ["newSession"]);
  });

  it("reports successful public loadSession resume and keeps replay suppression enabled", async () => {
    const suppress: boolean[] = [];
    const connection = fakeResumeConnection();
    const result = await startOrResumeAcpSession(connection, { agentCapabilities: { loadSession: true } }, "old-session", "/workspace", undefined, (value) => suppress.push(value));

    assert.deepEqual(result, {
      sessionResponse: { sessionId: "old-session" },
      resumeAttempted: true,
      contextResumed: true,
      resumeStatus: "resumed",
    });
    assert.deepEqual(connection.calls, ["loadSession:old-session"]);
    assert.deepEqual(suppress, [true]);
  });

  it("falls back to newSession when loadSession is unsupported", async () => {
    const logs: Record<string, unknown>[] = [];
    const connection = fakeResumeConnection();
    const result = await startOrResumeAcpSession(connection, { agentCapabilities: { loadSession: false } }, "old-session", "/workspace", (record) => logs.push(record), () => undefined);

    assert.equal(result.resumeAttempted, true);
    assert.equal(result.contextResumed, false);
    assert.equal(result.resumeStatus, "unsupported");
    assert.deepEqual(result.sessionResponse, { sessionId: "new-session" });
    assert.deepEqual(connection.calls, ["newSession"]);
    assert.deepEqual(logs, [{ event: "copilot.session.resume_unsupported", acpSessionId: "old-session" }]);
  });

  it("falls back to newSession when loadSession fails", async () => {
    const suppress: boolean[] = [];
    const logs: Record<string, unknown>[] = [];
    const connection = fakeResumeConnection(new Error("missing session token=ghp_123456789012345678901234"));
    const result = await startOrResumeAcpSession(connection, { agentCapabilities: { loadSession: true } }, "old-session", "/workspace", (record) => logs.push(record), (value) => suppress.push(value));

    assert.equal(result.resumeAttempted, true);
    assert.equal(result.contextResumed, false);
    assert.equal(result.resumeStatus, "failed");
    assert.deepEqual(result.sessionResponse, { sessionId: "new-session" });
    assert.deepEqual(connection.calls, ["loadSession:old-session", "newSession"]);
    assert.deepEqual(suppress, [true, false]);
    assert.deepEqual(logs, [
      {
        event: "copilot.session.resume_started",
        acpSessionId: "old-session",
        timeoutMs: 60_000,
      },
      {
        event: "copilot.session.resume_failed",
        acpSessionId: "old-session",
        error: "missing session token=[redacted-token]",
      },
    ]);
  });

  it("bounds a stalled loadSession so the runner can restart with bounded memory", async () => {
    const suppress: boolean[] = [];
    const logs: Record<string, unknown>[] = [];
    const connection = fakeResumeConnection("pending");

    await assert.rejects(
      startOrResumeAcpSession(
        connection,
        { agentCapabilities: { loadSession: true } },
        "old-session",
        "/workspace",
        (record) => logs.push(record),
        (value) => suppress.push(value),
        5,
      ),
      (error) => error instanceof AcpResumeTimeoutError && error.timeoutMs === 5,
    );

    assert.deepEqual(connection.calls, ["loadSession:old-session"]);
    assert.deepEqual(suppress, [true]);
    assert.deepEqual(logs, [
      { event: "copilot.session.resume_started", acpSessionId: "old-session", timeoutMs: 5 },
      { event: "copilot.session.resume_timed_out", acpSessionId: "old-session", timeoutMs: 5 },
    ]);
  });
});

function fakeResumeConnection(loadBehavior?: Error | "pending"): AcpSessionConnection & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async loadSession(params) {
      calls.push(`loadSession:${params.sessionId}`);
      if (loadBehavior === "pending") await new Promise<never>(() => undefined);
      if (loadBehavior) throw loadBehavior;
      return {};
    },
    async newSession() {
      calls.push("newSession");
      return { sessionId: "new-session" };
    },
  };
}
