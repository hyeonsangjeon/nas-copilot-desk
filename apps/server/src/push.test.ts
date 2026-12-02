import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import type { SessionActivitySnapshot } from "./supervisor.js";
import { pushNotificationForTransition, validatePushSubscription } from "./push.js";

describe("Web Push", () => {
  it("accepts only bounded HTTPS subscriptions with encryption keys", () => {
    const subscription = validatePushSubscription({
      endpoint: "https://push.example.test/subscription",
      expirationTime: null,
      keys: { p256dh: "p".repeat(64), auth: "a".repeat(24) },
    });
    assert.equal(subscription.endpoint, "https://push.example.test/subscription");
    assert.throws(
      () => validatePushSubscription({ endpoint: "http://push.example.test", keys: { p256dh: "p".repeat(64), auth: "a".repeat(24) } }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_push_endpoint",
    );
  });

  it("emits metadata-only approval, completion, and failure notifications", () => {
    const working = session({ status: "streaming", promptActive: true });
    const approval = session({ status: "waiting_for_approval", promptActive: true });
    const completed = session({ status: "completed", promptActive: false });
    const failed = session({ status: "failed", promptActive: false });
    const approvalPayload = pushNotificationForTransition(working, approval, "https://desk.example.test");
    assert.equal(approvalPayload?.kind, "approval");
    assert.equal(JSON.stringify(approvalPayload).includes("secret prompt"), false);
    assert.equal(pushNotificationForTransition(working, completed, "https://desk.example.test")?.kind, "completed");
    assert.equal(pushNotificationForTransition(working, failed, "https://desk.example.test")?.kind, "failed");
    assert.equal(pushNotificationForTransition(completed, completed, "https://desk.example.test"), undefined);
  });
});

function session(overrides: Partial<SessionActivitySnapshot>): SessionActivitySnapshot {
  return {
    sessionId: "session-1",
    pinned: false,
    projectRoot: "/workspace/project",
    status: "completed",
    settings: { model: "auto", reasoningEffort: "high", longContext: true, permissionMode: "ask" },
    mode: "ask",
    runtime: "copilot",
    runtimeSessionIds: {},
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:01:00.000Z",
    memory: { turnCount: 1, retainedTurns: 1, recentFileCount: 0, compactionCount: 0, nativeAutoCompact: { enabled: true, startsAtPercent: 80, pausesAtPercent: 95 } },
    promptQueue: [],
    runnerActive: true,
    promptActive: false,
    ...overrides,
    workspace: overrides.workspace ?? { strategy: "direct", sourceRoot: "/workspace/project", workingRoot: "/workspace/project", managed: false },
  };
}
