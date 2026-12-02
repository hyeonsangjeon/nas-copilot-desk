import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AGENT_RUNTIME_OPTIONS, type DeskEvent } from "@nas-copilot-desk/core";
import { createHttpDeskClient, createMockClient, type HttpDeskClientRuntime } from "./client.js";

describe("HTTP Desk client WebSocket subscription", () => {
  it("reconnects after close and receives replayed events without cleanup leaks", () => {
    const runtime = createFakeRuntime();
    const states: string[] = [];
    const events: DeskEvent[] = [];
    const client = createHttpDeskClient(runtime);
    const unsubscribe = client.subscribe("session-1", (event) => events.push(event), (state) => states.push(state));

    assert.equal(runtime.sockets.length, 1);
    runtime.sockets[0].open();
    runtime.sockets[0].message(eventMessage(1, "session.status"));
    runtime.sockets[0].close(1006);
    assert.deepEqual(states, ["open", "closed"]);
    assert.equal(runtime.timers.size, 1);

    runtime.runTimer(0);
    assert.equal(runtime.sockets.length, 2);
    runtime.sockets[1].open();
    runtime.sockets[1].message(eventMessage(1, "session.status"));
    runtime.sockets[1].message(eventMessage(2, "timeline.agent_text_delta"));
    assert.deepEqual(events.map((event) => event.seq), [1, 1, 2]);

    unsubscribe();
    runtime.sockets[1].close(1000);
    assert.equal(runtime.timers.size, 0);
    assert.equal(runtime.sockets.length, 2);
  });

  it("does not reconnect after policy/auth close code 1008", () => {
    const runtime = createFakeRuntime();
    const states: string[] = [];
    const client = createHttpDeskClient(runtime);
    client.subscribe("session-1", () => undefined, (state) => states.push(state));

    runtime.sockets[0].open();
    runtime.sockets[0].close(1008);

    assert.deepEqual(states, ["open", "error"]);
    assert.equal(runtime.timers.size, 0);
    assert.equal(runtime.sockets.length, 1);
  });

  it("subscribes to live activity for every session", () => {
    const runtime = createFakeRuntime();
    const counts: number[] = [];
    const client = createHttpDeskClient(runtime);
    const unsubscribe = client.subscribeSessions((state) => counts.push(state.activeCount));

    assert.match(runtime.sockets[0].url, /scope=sessions$/);
    runtime.sockets[0].open();
    runtime.sockets[0].message(JSON.stringify({
      type: "sessions",
      state: { sessions: [], activeCount: 2, maxConcurrentSessions: 3 },
    }));
    assert.deepEqual(counts, [2]);

    unsubscribe();
    assert.equal(runtime.timers.size, 0);
  });
});

describe("Mock Desk client multi-adapter & approval firewall", () => {
  it("exposes all 7 official adapters, generic workspace paths, and official Claude auth", async () => {
    const client = createMockClient();
    const bootstrap = await client.bootstrap();
    const { runtimes } = await client.getRuntimes(true);
    const claudeRuntime = await client.getClaudeRuntime(true);

    assert.deepEqual(
      bootstrap.agentRuntimes.map((item) => item.id),
      AGENT_RUNTIME_OPTIONS.map((item) => item.id),
    );
    assert.equal(runtimes.length, 7);
    for (const adapter of runtimes) {
      assert.ok(adapter.models && adapter.models.length > 0, `${adapter.id} should provide models`);
      assert.ok(adapter.kind === "cli" || adapter.kind === "byok" || adapter.kind === "local");
    }
    assert.equal(bootstrap.alwaysApproveGitPush, true);
    assert.deepEqual(bootstrap.projectRoots, ["/workspaces"]);
    assert.equal(bootstrap.projects[0]?.path, "/workspaces/acme-api");
    assert.equal(claudeRuntime.authMethod, "claude-login");
    assert.equal(claudeRuntime.accountLabel, "Anthropic Official");
  });

  it("emits a high-risk GIT PUSH approval firewall gate and resolves cleanly on approve or deny", async () => {
    const client = createMockClient();
    const bootstrap = await client.bootstrap();
    const session = bootstrap.sessions[0];
    assert.ok(session);

    const gated = await client.prompt(session.sessionId, "Please fix the auth guard and push branch", "ask");
    assert.equal(gated.status, "waiting_for_approval");
    assert.equal(gated.pendingApproval?.riskLevel, "high");
    assert.equal(gated.pendingApproval?.riskCategory, "git_push");
    assert.equal(gated.pendingApproval?.riskLabel, "GIT PUSH");
    assert.equal(gated.pendingApproval?.isGitPush, true);
    assert.match(gated.pendingApproval?.command ?? "", /git push origin desk\/fix-auth-guard/);
    assert.equal(gated.pendingApproval?.cwd, "/workspaces/acme-api/.desk-worktrees/fix-auth-guard");

    await client.resolveApproval(session.sessionId, gated.pendingApproval!.approvalId, "reject");
    const afterDeny = (await client.bootstrap()).sessions.find((item) => item.sessionId === session.sessionId);
    assert.equal(afterDeny?.status, "completed");
    assert.equal(afterDeny?.pendingApproval, undefined);
    assert.match(afterDeny?.latestAgentMessage ?? "", /Blocked by the pre-execution approval firewall/);

    // Git push remains gated even in YOLO mode.
    const yoloSession = await client.createSession(
      "/workspaces/acme-api",
      { model: "gpt-5-codex", reasoningEffort: "high", longContext: true, permissionMode: "yolo" },
      "ask",
      "worktree",
      "codex",
    );
    const yoloPush = await client.prompt(yoloSession.sessionId, "deploy fix and push", "ask");
    assert.equal(yoloPush.status, "waiting_for_approval");
    assert.equal(yoloPush.pendingApproval?.isGitPush, true);
    await client.resolveApproval(yoloSession.sessionId, yoloPush.pendingApproval!.approvalId, "allow");
    const afterApprove = (await client.bootstrap()).sessions.find((item) => item.sessionId === yoloSession.sessionId);
    assert.equal(afterApprove?.status, "completed");
    assert.equal(afterApprove?.pendingApproval, undefined);
  });

  it("enforces compatible models during existing-session handoff", async () => {
    const client = createMockClient();
    const session = (await client.bootstrap()).sessions[0];
    assert.ok(session);

    await assert.rejects(() => client.handoffSession(session.sessionId, "codex"), /compatible with Codex CLI/);
    await client.updateSessionModel(session.sessionId, "gpt-5-codex");
    const handedOff = await client.handoffSession(session.sessionId, "codex");
    assert.equal(handedOff.runtime, "codex");
  });
});

function createFakeRuntime(): HttpDeskClientRuntime & {
  sockets: FakeSocket[];
  timers: Map<number, () => void>;
  runTimer(id: number): void;
} {
  const sockets: FakeSocket[] = [];
  const timers = new Map<number, () => void>();
  let nextTimerId = 0;
  return {
    WebSocket: class extends FakeSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    } as unknown as typeof WebSocket,
    location: { protocol: "http:", host: "127.0.0.1:3000" },
    setTimeout(callback: () => void) {
      const id = nextTimerId;
      nextTimerId += 1;
      timers.set(id, callback as () => void);
      return id;
    },
    clearTimeout(timer: number) {
      timers.delete(timer as unknown as number);
    },
    sockets,
    timers,
    runTimer(id: number) {
      const timer = timers.get(id);
      timers.delete(id);
      assert.ok(timer);
      timer();
    },
  };
}

class FakeSocket extends EventTarget {
  static readonly CLOSED = 3;
  static readonly CLOSING = 2;
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readonly CLOSED = FakeSocket.CLOSED;
  readonly CLOSING = FakeSocket.CLOSING;
  readonly CONNECTING = FakeSocket.CONNECTING;
  readonly OPEN = FakeSocket.OPEN;
  readyState = FakeSocket.CONNECTING;

  constructor(readonly url: string) {
    super();
  }

  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  message(data: string): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  close(code = 1000): void {
    this.readyState = FakeSocket.CLOSED;
    const event = new Event("close") as Event & { code: number };
    event.code = code;
    this.dispatchEvent(event);
  }
}

function eventMessage(seq: number, type: string): string {
  return JSON.stringify({
    event: {
      seq,
      type,
      payload: {},
      sessionId: "session-1",
      emittedAt: "2026-07-14T00:00:00.000Z",
    },
  });
}
