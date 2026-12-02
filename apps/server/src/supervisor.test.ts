import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockAcpRunner, type AcpRunner, type RunningAcpSession } from "@nas-copilot-desk/acp-adapter";
import { SessionSupervisor } from "./supervisor.js";
import type { SessionStore, StoredSession } from "./session-store.js";

const logger = {
  info() {},
  warn() {},
  error() {},
};

describe("SessionSupervisor", () => {
  it("hands an existing session between Copilot and Claude while preserving both native ids", async () => {
    const copilotPrompts: string[] = [];
    const claudePrompts: string[] = [];
    const previousIds: Array<{ runtime: string; id?: string }> = [];
    const runner = (runtime: "copilot" | "claude", prompts: string[]): AcpRunner => ({
      async start(options) {
        previousIds.push({ runtime, id: options.previousAcpSessionId });
        return {
          ...runnerSessionMeta(options.previousAcpSessionId ?? `${runtime}-native`),
          async prompt(text) {
            prompts.push(text);
            options.emit("timeline.agent_text_delta", {
              text: `${runtime} completed the requested workspace change.`,
              messageId: `${runtime}-message`,
            });
            options.emit("files.changed", { files: [{ path: `src/${runtime}.ts`, status: "modified" }] });
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    });
    const copilot = runner("copilot", copilotPrompts);
    const claude = runner("claude", claudePrompts);
    const supervisor = new SessionSupervisor({
      runner: copilot,
      runners: { copilot, claude },
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 1000,
      logger,
    });
    const created = supervisor.createSession(
      "/workspace/project",
      { model: "claude-sonnet-4.5" },
      "ask",
      "direct",
      "copilot",
    );
    await supervisor.prompt(created.sessionId, "Implement the server change");

    const handedToClaude = await supervisor.handoff(created.sessionId, "claude");
    assert.equal(handedToClaude.sessionId, created.sessionId);
    assert.equal(handedToClaude.runtime, "claude");
    assert.equal(handedToClaude.settings.model, "claude-sonnet-4.5");
    assert.equal(handedToClaude.runtimeSessionIds.copilot, "copilot-native");
    assert.ok(handedToClaude.events.some((event) => event.type === "session.runtime_changed"));

    await supervisor.prompt(created.sessionId, "Continue from the Copilot work");
    assert.match(claudePrompts[0], /<desk-session-memory>/);
    assert.match(claudePrompts[0], /copilot completed the requested workspace change/);
    assert.match(claudePrompts[0], /src\/copilot\.ts/);

    const handedBack = await supervisor.handoff(created.sessionId, "copilot");
    assert.equal(handedBack.runtimeSessionIds.claude, "claude-native");
    await supervisor.prompt(created.sessionId, "Review what Claude changed");
    assert.equal(previousIds.at(-1)?.id, "copilot-native");
    assert.match(copilotPrompts.at(-1) ?? "", /claude completed the requested workspace change/);
  });

  it("rejects an incompatible Agent handoff before stopping the active runner", async () => {
    let disposed = 0;
    const runner: AcpRunner = {
      async start() {
        return {
          ...runnerSessionMeta("copilot-native"),
          async prompt() { return { stopReason: "end_turn" }; },
          async cancel() {},
          async dispose() { disposed += 1; },
        };
      },
    };
    const supervisor = new SessionSupervisor({
      runner,
      runners: { copilot: runner, claude: runner },
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 1000,
      logger,
    });
    const session = supervisor.createSession("/workspace/project", { model: "gpt-5" });
    await supervisor.prompt(session.sessionId, "Keep this Copilot runner alive");

    await assert.rejects(
      () => supervisor.handoff(session.sessionId, "claude"),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "model_runtime_mismatch",
    );
    const unchanged = supervisor.getSnapshot(session.sessionId);
    assert.equal(unchanged.runtime, "copilot");
    assert.equal(unchanged.settings.model, "gpt-5");
    assert.equal(unchanged.runnerActive, true);
    assert.equal(disposed, 0);
  });

  it("creates sessions with lifecycle events", () => {
    const supervisor = new SessionSupervisor({
      runner: createMockAcpRunner(1),
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 1000,
      logger,
    });

    const session = supervisor.createSession("/workspace/project");
    assert.equal(session.status, "starting");
    assert.equal(session.events[0].type, "session.status");
    assert.equal(session.events[0].seq, 1);
  });

  it("renames and pins sessions with bounded metadata", () => {
    const supervisor = new SessionSupervisor({
      runner: createMockAcpRunner(1),
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 1000,
      logger,
    });
    const session = supervisor.createSession("/workspace/project");
    const updated = supervisor.updateMetadata(session.sessionId, { name: "  Release   follow-up  ", pinned: true });

    assert.equal(updated.name, "Release follow-up");
    assert.equal(updated.pinned, true);
    assert.throws(() => supervisor.updateMetadata(session.sessionId, { name: "x".repeat(81) }), /80 characters/);
    assert.throws(() => supervisor.updateMetadata(session.sessionId, { pinned: "yes" }), /true or false/);
  });

  it("changes the model on the live ACP session without replacing its history", async () => {
    const selectedModels: string[] = [];
    const store = new CapturingStore();
    const runner: AcpRunner = {
      async start() {
        return {
          ...runnerSessionMeta("live-model-session"),
          async setModel(model) {
            selectedModels.push(model);
          },
          async prompt() {
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 1000,
      logger,
      store,
    });
    const session = supervisor.createSession("/workspace/project");
    await supervisor.prompt(session.sessionId, "keep this conversation");
    const eventCount = supervisor.getSnapshot(session.sessionId).events.length;

    const updated = await supervisor.updateModel(session.sessionId, "claude-opus-4.5");

    assert.equal(updated.sessionId, session.sessionId);
    assert.equal(updated.settings.model, "claude-opus-4.5");
    assert.equal(updated.events.length, eventCount);
    assert.deepEqual(selectedModels, ["claude-opus-4.5"]);
    assert.equal(store.sessions[0].settings.model, "claude-opus-4.5");
    await assert.rejects(
      Promise.resolve().then(() => supervisor.updateModel(session.sessionId, "--bad")),
      /model/,
    );
  });

  it("marks startup failures instead of leaving a turn connected forever", async () => {
    const runner: AcpRunner = {
      async start() {
        throw new Error("startup unavailable");
      },
    };
    const supervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 5000,
      logger,
    });
    const session = supervisor.createSession("/workspace/project");

    await assert.rejects(
      supervisor.prompt(session.sessionId, "hello"),
      /Copilot could not start this turn/,
    );

    const snapshot = supervisor.getSnapshot(session.sessionId);
    assert.equal(snapshot.status, "failed");
    assert.equal(snapshot.promptActive, false);
    const status = snapshot.events.filter((event) => event.type === "session.status").at(-1);
    assert.deepEqual(status?.payload, { status: "failed", reason: "startup_failed" });
  });

  it("rejects disallowed project roots", () => {
    const supervisor = new SessionSupervisor({
      runner: createMockAcpRunner(1),
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 1000,
      logger,
    });

    assert.throws(() => supervisor.createSession("/workspace/project-other"), /not allowed/);
  });

  it("correlates an approval exactly once", async () => {
    const supervisor = new SessionSupervisor({
      runner: createMockAcpRunner(1),
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 5000,
      logger,
    });
    const session = supervisor.createSession("/workspace/project");
    const prompt = supervisor.prompt(session.sessionId, "approval demo");

    await waitFor(() => supervisor.getSnapshot(session.sessionId).pendingApproval !== undefined);
    const approvalId = supervisor.getSnapshot(session.sessionId).pendingApproval?.approvalId;
    assert.ok(approvalId);

    supervisor.resolveApproval(session.sessionId, approvalId, "allow");
    assert.throws(
      () => supervisor.resolveApproval(session.sessionId, approvalId, "reject"),
      /Approval is no longer pending/,
    );

    await prompt;
    const events = supervisor.getSnapshot(session.sessionId).events;
    assert.equal(events.filter((event) => event.type === "approval.resolved").length, 1);
    assert.equal(supervisor.getSnapshot(session.sessionId).status, "completed");
  });

  it("denies without selecting an allow option when no reject option exists", async () => {
    let outcome: unknown;
    const runner: AcpRunner = {
      async start(options) {
        return {
          ...runnerSessionMeta("approval-intent"),
          async prompt() {
            outcome = await options.requestApproval({
              title: "Dangerous action",
              command: "npm test",
              cwd: options.cwd,
              risk: "Regression test",
              options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
            });
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 5000,
      logger,
    });
    const session = supervisor.createSession("/workspace/project");
    const prompt = supervisor.prompt(session.sessionId, "approval demo");
    await waitFor(() => supervisor.getSnapshot(session.sessionId).pendingApproval !== undefined);
    const approvalId = supervisor.getSnapshot(session.sessionId).pendingApproval?.approvalId;
    assert.ok(approvalId);

    assert.throws(() => supervisor.resolveApproval(session.sessionId, approvalId, "missing"), /not available/);
    supervisor.resolveApproval(session.sessionId, approvalId, "__cancel__");
    await prompt;
    assert.deepEqual(outcome, { outcome: { outcome: "cancelled" } });
  });

  it("queues prompts during an active turn and runs them in order after completion", async () => {
    const firstTurn = deferred<{ stopReason: string }>();
    const received: string[] = [];
    const runner: AcpRunner = {
      async start() {
        return {
          ...runnerSessionMeta("queued-turns"),
          async prompt(text) {
            received.push(text);
            if (received.length === 1) return firstTurn.promise;
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 5000, logger });
    const session = supervisor.createSession("/workspace/project");
    const first = supervisor.prompt(session.sessionId, "first");
    await waitFor(() => received.length === 1);

    await supervisor.prompt(session.sessionId, "second", "plan");
    const queued = supervisor.getSnapshot(session.sessionId).promptQueue;
    assert.equal(queued.length, 1);
    assert.equal(queued[0].text, "second");
    assert.equal(queued[0].mode, "plan");

    firstTurn.resolve({ stopReason: "end_turn" });
    await first;
    await waitFor(() => received.length === 2 && supervisor.getSnapshot(session.sessionId).status === "completed");
    assert.deepEqual(received, ["first", "second"]);
    assert.equal(supervisor.getSnapshot(session.sessionId).promptQueue.length, 0);
  });

  it("steers an active turn by cancelling only that turn and starting the selected queued prompt", async () => {
    let cancelCurrent: ((value: { stopReason: string }) => void) | undefined;
    const received: string[] = [];
    const runner: AcpRunner = {
      async start() {
        return {
          ...runnerSessionMeta("steer-turn"),
          async prompt(text) {
            received.push(text);
            if (received.length === 1) {
              return new Promise<{ stopReason: string }>((resolve) => { cancelCurrent = resolve; });
            }
            return { stopReason: "end_turn" };
          },
          async cancel() {
            cancelCurrent?.({ stopReason: "cancelled" });
          },
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 5000, logger });
    const session = supervisor.createSession("/workspace/project");
    const first = supervisor.prompt(session.sessionId, "old direction");
    await waitFor(() => received.length === 1);
    await supervisor.prompt(session.sessionId, "new direction");
    const queueId = supervisor.getSnapshot(session.sessionId).promptQueue[0]?.queueId;
    assert.ok(queueId);

    await supervisor.managePromptQueue(session.sessionId, queueId, "steer");
    await first;
    await waitFor(() => received.length === 2 && supervisor.getSnapshot(session.sessionId).status === "completed");
    assert.deepEqual(received, ["old direction", "new direction"]);
    assert.equal(supervisor.getSnapshot(session.sessionId).runnerActive, true);
  });

  it("steers away from a pending approval without leaving the ACP turn blocked", async () => {
    const received: string[] = [];
    let approvalOutcome: unknown;
    const runner: AcpRunner = {
      async start(options) {
        return {
          ...runnerSessionMeta("steer-approval"),
          async prompt(text) {
            received.push(text);
            if (received.length === 1) {
              approvalOutcome = await options.requestApproval({
                title: "Choose before steering",
                command: "npm test",
                cwd: options.cwd,
                risk: "Regression test",
                options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
              });
              return { stopReason: "cancelled" };
            }
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 5000, logger });
    const session = supervisor.createSession("/workspace/project");
    const first = supervisor.prompt(session.sessionId, "old approval path");
    await waitFor(() => supervisor.getSnapshot(session.sessionId).pendingApproval !== undefined);
    await supervisor.prompt(session.sessionId, "new direction");
    const queueId = supervisor.getSnapshot(session.sessionId).promptQueue[0]?.queueId;
    assert.ok(queueId);

    await supervisor.managePromptQueue(session.sessionId, queueId, "steer");
    await first;
    await waitFor(() => received.length === 2 && supervisor.getSnapshot(session.sessionId).status === "completed");
    assert.deepEqual(approvalOutcome, { outcome: { outcome: "cancelled" } });
    assert.equal(supervisor.getSnapshot(session.sessionId).pendingApproval, undefined);
    assert.equal(supervisor.getSnapshot(session.sessionId).events.filter((event) => event.type === "approval.resolved").length, 1);
  });

  it("shutdown disposes sessions and cancels pending approvals exactly once", async () => {
    let disposed = false;
    let approvalOutcome: unknown;
    const runner: AcpRunner = {
      async start(options) {
        return {
          ...runnerSessionMeta("shutdown"),
          async prompt() {
            approvalOutcome = await options.requestApproval({
              title: "Pending action",
              command: "npm test",
              cwd: options.cwd,
              risk: "Regression test",
              options: [
                { optionId: "allow", name: "Allow once", kind: "allow_once" },
                { optionId: "reject", name: "Reject once", kind: "reject_once" },
              ],
            });
            return { stopReason: "cancelled" };
          },
          async cancel() {},
          async dispose() {
            disposed = true;
          },
        };
      },
    };
    const supervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 5000,
      logger,
    });
    const session = supervisor.createSession("/workspace/project");
    void supervisor.prompt(session.sessionId, "approval demo").catch(() => undefined);
    await waitFor(() => supervisor.getSnapshot(session.sessionId).pendingApproval !== undefined);

    await supervisor.shutdown();
    assert.equal(disposed, true);
    assert.deepEqual(approvalOutcome, { outcome: { outcome: "cancelled" } });
  });

  it("disposes runner sessions during cancellation", async () => {
    let cancelled = false;
    const runner: AcpRunner = {
      async start() {
        return {
          ...runnerSessionMeta("test"),
          async prompt() {
            await new Promise(() => undefined);
            return { stopReason: "cancelled" };
          },
          async cancel() {
            cancelled = true;
          },
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 50,
      logger,
    });
    const session = supervisor.createSession("/workspace/project");
    void supervisor.prompt(session.sessionId, "hang").catch(() => undefined);

    await waitFor(() => cancelled);
    assert.equal(supervisor.getSnapshot(session.sessionId).status, "stopped");
  });

  it("dispose removes a session and disposes the runner exactly once", async () => {
    let disposeCount = 0;
    const runner: AcpRunner = {
      async start() {
        return {
          ...runnerSessionMeta("dispose-test"),
          async prompt() {
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {
            disposeCount += 1;
          },
        };
      },
    };
    const supervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 1000,
      logger,
    });
    const session = supervisor.createSession("/workspace/project");
    await supervisor.prompt(session.sessionId, "hello");

    await supervisor.dispose(session.sessionId);

    assert.equal(disposeCount, 1);
    assert.throws(() => supervisor.getSnapshot(session.sessionId), /Session not found/);
  });

  it("bounds hung runner cancellation and disposes exactly once on timeout, cancel, and dispose", async () => {
    await assertHungRunnerStop("timeout");
    await assertHungRunnerStop("cancel");
    await assertHungRunnerStop("dispose");
  });

  it("auto-approves only structured allow options in YOLO mode", async () => {
    const outcomes: unknown[] = [];
    const runner: AcpRunner = {
      async start(options) {
        return {
          ...runnerSessionMeta("yolo"),
          async prompt() {
            outcomes.push(await options.requestApproval({
              title: "Structured allow",
              options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
              risk: "test",
            }));
            outcomes.push(await options.requestApproval({
              title: "Label-only allow",
              options: [{ optionId: "label", name: "Allow once", kind: "unknown" }],
              risk: "test",
            }));
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 1000, logger });
    const session = supervisor.createSession("/workspace/project", { permissionMode: "yolo" });
    await supervisor.prompt(session.sessionId, "go");
    assert.deepEqual(outcomes, [
      { outcome: { outcome: "selected", optionId: "allow" } },
      { outcome: { outcome: "cancelled" } },
    ]);
  });

  it("always gates git push in YOLO mode by default while auto-approving regular commands", async () => {
    const outcomes: Array<{ cmd: string; outcome: unknown }> = [];
    const runner: AcpRunner = {
      async start(options) {
        return {
          ...runnerSessionMeta("yolo-firewall"),
          async prompt() {
            const safe = await options.requestApproval({
              title: "Run unit tests",
              command: "npm test",
              cwd: options.cwd,
              risk: "shell",
              options: [
                { optionId: "allow", name: "Allow once", kind: "allow_once" },
                { optionId: "reject", name: "Deny", kind: "reject_once" },
              ],
            });
            outcomes.push({ cmd: "npm test", outcome: safe });

            const push = await options.requestApproval({
              title: "Push commits to remote",
              command: "git push origin main",
              cwd: options.cwd,
              risk: "shell",
              options: [
                { optionId: "allow", name: "Allow once", kind: "allow_once" },
                { optionId: "reject", name: "Deny", kind: "reject_once" },
              ],
            });
            outcomes.push({ cmd: "git push", outcome: push });
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 5000,
      logger,
    });
    const session = supervisor.createSession("/workspace/project", { permissionMode: "yolo" });
    const prompt = supervisor.prompt(session.sessionId, "test and push");

    await waitFor(() => supervisor.getSnapshot(session.sessionId).pendingApproval !== undefined);
    const pending = supervisor.getSnapshot(session.sessionId).pendingApproval;
    assert.ok(pending);
    assert.equal(pending.command, "git push origin main");
    assert.equal(pending.riskLevel, "high");
    assert.equal(pending.riskCategory, "git_push");
    assert.equal(pending.riskLabel, "GIT PUSH");
    assert.equal(pending.isGitPush, true);

    const requestedEvent = supervisor.getSnapshot(session.sessionId).events.find((e) => e.type === "approval.requested");
    assert.ok(requestedEvent);
    assert.equal((requestedEvent.payload as { isGitPush?: boolean }).isGitPush, true);
    assert.equal((requestedEvent.payload as { riskLabel?: string }).riskLabel, "GIT PUSH");

    supervisor.resolveApproval(session.sessionId, pending.approvalId, "reject");
    await prompt;
    assert.deepEqual(outcomes, [
      { cmd: "npm test", outcome: { outcome: { outcome: "selected", optionId: "allow" } } },
      { cmd: "git push", outcome: { outcome: { outcome: "selected", optionId: "reject" } } },
    ]);
    await supervisor.stop(session.sessionId, "test_done");

    // In default ask mode, even regular commands are gated and classified.
    const askSession = supervisor.createSession("/workspace/project", { permissionMode: "ask" });
    const askPrompt = supervisor.prompt(askSession.sessionId, "ask mode check");
    await waitFor(() => supervisor.getSnapshot(askSession.sessionId).pendingApproval !== undefined);
    const askPending = supervisor.getSnapshot(askSession.sessionId).pendingApproval;
    assert.equal(askPending?.command, "npm test");
    assert.equal(askPending?.riskLevel, "medium");
    assert.equal(askPending?.riskCategory, "shell");
    assert.equal(askPending?.isGitPush, false);
    supervisor.resolveApproval(askSession.sessionId, askPending!.approvalId, "allow");
    await waitFor(() => supervisor.getSnapshot(askSession.sessionId).pendingApproval?.command === "git push origin main");
    const pushPending = supervisor.getSnapshot(askSession.sessionId).pendingApproval;
    supervisor.resolveApproval(askSession.sessionId, pushPending!.approvalId, "reject");
    await askPrompt;
    await supervisor.stop(askSession.sessionId, "test_done");

    // When alwaysApproveGitPush is explicitly disabled, YOLO auto-approves git push too.
    const permissiveSupervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 5000,
      alwaysApproveGitPush: false,
      logger,
    });
    const yoloAll = permissiveSupervisor.createSession("/workspace/project", { permissionMode: "yolo" });
    await permissiveSupervisor.prompt(yoloAll.sessionId, "allow everything");
    assert.equal(permissiveSupervisor.getSnapshot(yoloAll.sessionId).status, "completed");
    assert.equal(permissiveSupervisor.getSnapshot(yoloAll.sessionId).pendingApproval, undefined);
  });

  it("switches and persists the validated ACP mode for each prompt", async () => {
    const selectedModes: string[] = [];
    let startMode: string | undefined;
    const store = new CapturingStore();
    const runner: AcpRunner = {
      async start(options) {
        startMode = options.mode;
        return {
          ...runnerSessionMeta("mode-test"),
          async setMode(mode) {
            selectedModes.push(mode);
          },
          async prompt() {
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 1000, logger, store });
    const session = supervisor.createSession("/workspace/project", undefined, "plan");

    await supervisor.prompt(session.sessionId, "finish the task", "goal");

    const snapshot = supervisor.getSnapshot(session.sessionId);
    assert.equal(startMode, "goal");
    assert.deepEqual(selectedModes, ["goal"]);
    assert.equal(snapshot.mode, "goal");
    assert.equal(store.sessions[0].mode, "goal");
    assert.ok(snapshot.events.some((event) => event.type === "timeline.user_message" && (event.payload as { mode?: string }).mode === "goal"));
    assert.throws(() => supervisor.prompt(session.sessionId, "bad", "--mode=autopilot"), /mode/);
  });

  it("retains history when stopping a session for settings changes", async () => {
    const store = new CapturingStore();
    const supervisor = new SessionSupervisor({
      runner: createMockAcpRunner(1),
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 1000,
      logger,
      store,
    });
    const session = supervisor.createSession("/workspace/project");
    await supervisor.stop(session.sessionId);
    const stopped = supervisor.getSnapshot(session.sessionId);
    assert.equal(stopped.status, "stopped");
    assert.ok(stopped.events.some((event) => event.type === "session.status" && (event.payload as { reason?: string }).reason === "settings_changed"));
    assert.equal(store.sessions.length, 1);
    assert.equal(store.sessions[0].sessionId, session.sessionId);
  });

  it("restores visible history, cancels dangling approvals, and continues sequence with previous ACP id", async () => {
    let previousAcpSessionId: string | undefined;
    const store = new CapturingStore([
      {
        sessionId: "stored",
        projectRoot: "/workspace/project",
        status: "completed",
        settings: { model: "claude-sonnet-4.5", reasoningEffort: "max", longContext: true, permissionMode: "ask" },
        createdAt: "2026-07-13T00:00:00.000Z",
        updatedAt: "2026-07-13T00:00:01.000Z",
        acpSessionId: "acp-stored",
        events: [
          event(1, "timeline.user_message", { text: "old" }),
          event(2, "approval.requested", { approvalId: "a1", title: "Old approval" }),
        ],
      },
    ]);
    const runner: AcpRunner = {
      async start(options) {
        previousAcpSessionId = options.previousAcpSessionId;
        return {
          ...runnerSessionMeta(options.previousAcpSessionId ?? "new-acp", {
            resumeAttempted: Boolean(options.previousAcpSessionId),
            contextResumed: Boolean(options.previousAcpSessionId),
            resumeStatus: options.previousAcpSessionId ? "resumed" : "none",
          }),
          async prompt() {
            options.emit("timeline.agent_text_delta", { text: "continued", messageId: "m1" });
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 1000, logger, store });
    const restored = supervisor.getSnapshot("stored");
    assert.equal(restored.restored, true);
    assert.ok(restored.events.some((item) => item.type === "approval.resolved"));
    await supervisor.prompt("stored", "next");
    assert.equal(previousAcpSessionId, "acp-stored");
    const events = supervisor.getSnapshot("stored").events;
    assert.ok(Math.max(...events.map((item) => item.seq)) > 3);
    assert.ok(events.some((item) => item.type === "timeline.agent_text_delta" && item.seq > 3));
  });

  it("persists bounded memory metadata for each completed session turn", async () => {
    const store = new CapturingStore();
    const runner: AcpRunner = {
      async start(options) {
        return {
          ...runnerSessionMeta("memory-session"),
          async prompt() {
            options.emit("timeline.agent_text_delta", { text: "Remembered response", messageId: "memory" });
            options.emit("files.changed", { files: [{ path: "src/auth.ts", status: "modified" }] });
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 1000, logger, store });
    const session = supervisor.createSession("/workspace/project");
    await supervisor.prompt(session.sessionId, "Remember this decision");

    const snapshot = supervisor.getSnapshot(session.sessionId);
    assert.equal(snapshot.memory.turnCount, 1);
    assert.equal(snapshot.memory.retainedTurns, 1);
    assert.equal(snapshot.memory.recentFileCount, 1);
    assert.equal(store.sessions[0].memory?.recentTurns[0].assistant, "Remembered response");
  });

  it("injects same-session recovery memory once when native ACP resume fails", async () => {
    let receivedPrompt = "";
    const store = new CapturingStore([{
      sessionId: "stored-memory",
      projectRoot: "/workspace/project",
      status: "completed",
      settings: { model: "claude-sonnet-4.5", reasoningEffort: "max", longContext: true, permissionMode: "ask" },
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:00:02.000Z",
      acpSessionId: "missing-acp",
      events: [
        event(1, "timeline.user_message", { text: "Use OAuth" }),
        event(2, "timeline.agent_text_delta", { text: "OAuth was implemented." }),
      ],
    }]);
    const runner: AcpRunner = {
      async start() {
        return {
          ...runnerSessionMeta("fresh-acp", { resumeAttempted: true, contextResumed: false, resumeStatus: "failed" }),
          async prompt(text) {
            receivedPrompt = text;
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 1000, logger, store });
    await supervisor.prompt("stored-memory", "Continue the feature");

    assert.match(receivedPrompt, /<desk-session-memory>/);
    assert.match(receivedPrompt, /Use OAuth/);
    assert.match(receivedPrompt, /Current user request:\n\nContinue the feature/);
    const snapshot = supervisor.getSnapshot("stored-memory");
    assert.ok(snapshot.events.some((item) => item.type === "memory.fallback_used"));
    assert.ok(snapshot.memory.fallbackUsedAt);
  });

  it("shares bounded project memory across sessions and injects it once per runner", async () => {
    const received: string[] = [];
    const runner: AcpRunner = {
      async start(options) {
        return {
          ...runnerSessionMeta(`project-memory-${options.sessionId}`),
          async prompt(text) {
            received.push(text);
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 1000, logger });
    const first = supervisor.createSession("/workspace/project");
    const memory = supervisor.addProjectMemory(first.sessionId, "Use the public service boundary.");
    assert.equal(memory.length, 1);
    await supervisor.prompt(first.sessionId, "Implement the next change");
    await supervisor.prompt(first.sessionId, "Continue");
    assert.match(received[0]!, /<nas-copilot-desk-project-memory>/);
    assert.match(received[0]!, /Use the public service boundary/);
    assert.doesNotMatch(received[1]!, /nas-copilot-desk-project-memory/);

    await supervisor.stop(first.sessionId, "test");
    const second = supervisor.createSession("/workspace/project");
    assert.equal(supervisor.listProjectMemory(second.sessionId)[0]?.text, "Use the public service boundary.");
    await supervisor.prompt(second.sessionId, "Inspect the project");
    assert.match(received[2]!, /Use the public service boundary/);
  });

  it("runs native ACP compaction and records per-session compaction metadata", async () => {
    let compactFocus: string | undefined;
    const runner: AcpRunner = {
      async start() {
        return {
          ...runnerSessionMeta("compact-session"),
          async prompt() { return { stopReason: "end_turn" }; },
          async compact(focus) {
            compactFocus = focus;
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 1000, logger });
    const session = supervisor.createSession("/workspace/project");
    await supervisor.prompt(session.sessionId, "First turn");
    await supervisor.compact(session.sessionId, "focus on auth");

    const snapshot = supervisor.getSnapshot(session.sessionId);
    assert.equal(compactFocus, "focus on auth");
    assert.equal(snapshot.memory.compactionCount, 1);
    assert.ok(snapshot.memory.lastCompactedAt);
    assert.ok(snapshot.events.some((item) => item.type === "memory.compacted"));
    await assert.rejects(() => supervisor.compact(session.sessionId, "x".repeat(501)), /500 characters/);
  });

  it("updates restored resume notes after runner start outcomes", async () => {
    await assertResumeNote("resumed", "Visible history was restored and Copilot context resumed for this turn.", false, "acp-stored");
    await assertResumeNote("unsupported", "Visible history was restored, but this turn started a fresh Copilot context.", true, "acp-stored");
    await assertResumeNote("failed", "Visible history was restored, but this turn started a fresh Copilot context.", true, "acp-stored");
    await assertResumeNote("none", undefined, false, undefined);
  });

  it("keeps independent project sessions alive in parallel and publishes activity", async () => {
    const runner = hangingRunner();
    const supervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/alpha", "/workspace/beta"],
      promptTimeoutMs: 5000,
      maxConcurrentSessions: 3,
      logger,
    });
    const alpha = supervisor.createSession("/workspace/alpha");
    const beta = supervisor.createSession("/workspace/beta");
    const activity: number[] = [];
    const unsubscribe = supervisor.subscribeActivity((state) => activity.push(state.activeCount));

    const alphaPrompt = supervisor.prompt(alpha.sessionId, "alpha").catch(() => undefined);
    const betaPrompt = supervisor.prompt(beta.sessionId, "beta").catch(() => undefined);
    await waitFor(() => supervisor.getActivityState().activeCount === 2);

    assert.equal(supervisor.getSnapshot(alpha.sessionId).runnerActive, true);
    assert.equal(supervisor.getSnapshot(beta.sessionId).runnerActive, true);
    assert.ok(activity.includes(2));

    await Promise.all([supervisor.stop(alpha.sessionId, "test_done"), supervisor.stop(beta.sessionId, "test_done")]);
    await Promise.all([alphaPrompt, betaPrompt]);
    unsubscribe();
    assert.equal(supervisor.getActivityState().activeCount, 0);
  });

  it("includes the latest bounded Copilot response in fleet activity", async () => {
    const runner: AcpRunner = {
      async start(options) {
        return {
          ...runnerSessionMeta("activity-message"),
          async prompt() {
            options.emit("timeline.agent_text_delta", { text: "I need one choice.\n", messageId: "choice" });
            options.emit("timeline.agent_text_delta", { text: "1. Keep direct\n2. Create worktree", messageId: "choice" });
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async dispose() {},
        };
      },
    };
    const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 1000, logger });
    const created = supervisor.createSession("/workspace/project");

    await supervisor.prompt(created.sessionId, "Choose a workspace");

    assert.equal(
      supervisor.getActivityState().sessions[0]?.latestAgentMessage,
      "I need one choice.\n1. Keep direct\n2. Create worktree",
    );
  });

  it("enforces the concurrent runner limit before a fourth session starts", async () => {
    const roots = ["alpha", "beta", "gamma", "delta"].map((name) => `/workspace/${name}`);
    const supervisor = new SessionSupervisor({
      runner: hangingRunner(),
      projectRoots: roots,
      promptTimeoutMs: 5000,
      maxConcurrentSessions: 3,
      logger,
    });
    const sessions = roots.map((root) => supervisor.createSession(root));
    const prompts = sessions.slice(0, 3).map((session) => supervisor.prompt(session.sessionId, "work").catch(() => undefined));
    await waitFor(() => supervisor.getActivityState().activeCount === 3);

    assert.throws(
      () => supervisor.prompt(sessions[3].sessionId, "fourth"),
      (error) => error instanceof Error && "code" in error && error.code === "concurrent_session_limit",
    );

    await Promise.all(sessions.slice(0, 3).map((session) => supervisor.stop(session.sessionId, "test_done")));
    await Promise.all(prompts);
  });

  it("allows parent and child projects in parallel but blocks the exact same working directory", async () => {
    const supervisor = new SessionSupervisor({
      runner: hangingRunner(),
      projectRoots: ["/workspace"],
      promptTimeoutMs: 5000,
      logger,
    });
    const parent = supervisor.createSession("/workspace/project");
    const child = supervisor.createSession("/workspace/project/packages/web");
    const duplicate = supervisor.createSession("/workspace/project");
    const parentPrompt = supervisor.prompt(parent.sessionId, "parent").catch(() => undefined);
    await waitFor(() => supervisor.getSnapshot(parent.sessionId).runnerActive);

    const childPrompt = supervisor.prompt(child.sessionId, "child").catch(() => undefined);
    await waitFor(() => supervisor.getSnapshot(child.sessionId).runnerActive);

    assert.throws(
      () => supervisor.prompt(duplicate.sessionId, "duplicate"),
      (error) => error instanceof Error && "code" in error && error.code === "project_in_use",
    );
    assert.equal(supervisor.getActivityState().activeCount, 2);

    await Promise.all([
      supervisor.stop(parent.sessionId, "test_done"),
      supervisor.stop(child.sessionId, "test_done"),
    ]);
    await Promise.all([parentPrompt, childPrompt]);
  });

  it("disposes a runner that finishes starting after the session was stopped", async () => {
    const started = deferred<RunningAcpSession>();
    let disposeCount = 0;
    const runner: AcpRunner = { start: async () => started.promise };
    const supervisor = new SessionSupervisor({
      runner,
      projectRoots: ["/workspace/project"],
      promptTimeoutMs: 5000,
      logger,
    });
    const session = supervisor.createSession("/workspace/project");
    const prompt = supervisor.prompt(session.sessionId, "start slowly").catch(() => undefined);
    await waitFor(() => supervisor.getSnapshot(session.sessionId).runnerActive);

    const stopping = supervisor.stop(session.sessionId, "user_stopped");
    started.resolve({
      ...runnerSessionMeta("late-start"),
      async prompt() { return { stopReason: "end_turn" }; },
      async cancel() {},
      async dispose() { disposeCount += 1; },
    });

    await stopping;
    await prompt;
    const snapshot = supervisor.getSnapshot(session.sessionId);
    assert.equal(disposeCount, 1);
    assert.equal(snapshot.runnerActive, false);
    assert.equal(snapshot.status, "stopped");
  });
});

async function assertResumeNote(
  resumeStatus: RunningAcpSession["resumeStatus"],
  expectedNote: string | undefined,
  expectedRestored: boolean,
  storedAcpSessionId: string | undefined,
): Promise<void> {
  const store = new CapturingStore([
    {
      sessionId: "stored",
      projectRoot: "/workspace/project",
      status: "completed",
      settings: { model: "claude-sonnet-4.5", reasoningEffort: "max", longContext: true, permissionMode: "ask" },
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:00:01.000Z",
      acpSessionId: storedAcpSessionId,
      events: [event(1, "timeline.user_message", { text: "old" })],
    },
  ]);
  const runner: AcpRunner = {
    async start(options) {
      return {
        ...runnerSessionMeta(resumeStatus === "resumed" ? options.previousAcpSessionId ?? "new-acp" : "new-acp", {
          resumeAttempted: Boolean(options.previousAcpSessionId),
          contextResumed: resumeStatus === "resumed",
          resumeStatus,
        }),
        async prompt() {
          return { stopReason: "end_turn" };
        },
        async cancel() {},
        async dispose() {},
      };
    },
  };
  const supervisor = new SessionSupervisor({ runner, projectRoots: ["/workspace/project"], promptTimeoutMs: 1000, logger, store });
  await supervisor.prompt("stored", "next");
  const snapshot = supervisor.getSnapshot("stored");
  assert.equal(snapshot.resumeNote, expectedNote);
  assert.equal(snapshot.restored, expectedRestored);
}

class CapturingStore implements SessionStore {
  sessions: StoredSession[];

  constructor(sessions: StoredSession[] = []) {
    this.sessions = sessions;
  }

  load(): StoredSession[] {
    return this.sessions;
  }

  save(sessions: StoredSession[]): void {
    this.sessions = sessions;
  }
}

function event(seq: number, type: string, payload: unknown) {
  return {
    seq,
    type,
    payload,
    sessionId: "stored",
    emittedAt: `2026-07-13T00:00:0${seq}.000Z`,
  };
}

async function assertHungRunnerStop(mode: "timeout" | "cancel" | "dispose"): Promise<void> {
  let disposeCount = 0;
  let cancelCalled = false;
  const runner: AcpRunner = {
    async start() {
      return {
        acpSessionId: `hung-${mode}`,
        resumeAttempted: false,
        contextResumed: false,
        resumeStatus: "none",
        async setModel() {},
        async setMode() {},
        async compact() { return { stopReason: "end_turn" }; },
        async prompt() {
          await new Promise(() => undefined);
          return { stopReason: "end_turn" };
        },
        async cancel() {
          cancelCalled = true;
          await new Promise(() => undefined);
        },
        async dispose() {
          disposeCount += 1;
        },
      };
    },
  };
  const supervisor = new SessionSupervisor({
    runner,
    projectRoots: ["/workspace/project"],
    promptTimeoutMs: mode === "timeout" ? 20 : 5000,
    cancelGraceMs: 10,
    logger,
  });
  const session = supervisor.createSession("/workspace/project");
  const prompt = supervisor.prompt(session.sessionId, "hang").catch(() => undefined);
  await waitFor(() => supervisor.getSnapshot(session.sessionId).status === "streaming");

  const start = Date.now();
  if (mode === "cancel") {
    await supervisor.cancel(session.sessionId);
  } else if (mode === "dispose") {
    await supervisor.dispose(session.sessionId);
  } else {
    await prompt;
  }

  assert.ok(Date.now() - start < 500, `${mode} should not wait for the hung cancel forever`);
  assert.equal(cancelCalled, true);
  assert.equal(disposeCount, 1);
  if (mode !== "dispose") {
    const snapshot = supervisor.getSnapshot(session.sessionId);
    assert.equal(snapshot.status, "stopped");
    assert.ok(snapshot.events.some((event) => event.type === "session.status" && (event.payload as { reason?: string }).reason === (mode === "timeout" ? "prompt_timeout" : "cancelled")));
  } else {
    assert.throws(() => supervisor.getSnapshot(session.sessionId), /Session not found/);
  }
}

function runnerSessionMeta(
  acpSessionId: string,
  overrides: Partial<Pick<RunningAcpSession, "resumeAttempted" | "contextResumed" | "resumeStatus">> = {},
): Pick<RunningAcpSession, "acpSessionId" | "resumeAttempted" | "contextResumed" | "resumeStatus" | "setModel" | "setMode" | "compact"> {
  return {
    acpSessionId,
    resumeAttempted: false,
    contextResumed: false,
    resumeStatus: "none",
    async setModel() {},
    async setMode() {},
    async compact() { return { stopReason: "end_turn" }; },
    ...overrides,
  };
}

function hangingRunner(): AcpRunner {
  return {
    async start(options) {
      return {
        ...runnerSessionMeta(`parallel-${options.sessionId}`),
        async prompt() {
          await new Promise(() => undefined);
          return { stopReason: "cancelled" };
        },
        async cancel() {},
        async dispose() {},
      };
    },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for predicate.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
