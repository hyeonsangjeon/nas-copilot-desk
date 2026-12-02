import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type { AcpRunnerStartOptions } from "@nas-copilot-desk/acp-adapter";
import {
  buildCodexExecArgs,
  codexOfficialEnvironment,
  createCodexAgentRunner,
  createCodexRuntimeManager,
  parseCodexLoginStatus,
  parseCodexVersion,
  type CodexChildProcessLike,
} from "./codex-runtime.js";

function createFakeChild(onStdinDone?: (stdinText: string, child: FakeChild) => void): FakeChild {
  return new FakeChild(onStdinDone);
}

class FakeChild extends EventEmitter implements CodexChildProcessLike {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  private stdinChunks: Buffer[] = [];

  constructor(onStdinDone?: (stdinText: string, child: FakeChild) => void) {
    super();
    this.stdin.on("data", (chunk: Buffer) => this.stdinChunks.push(chunk));
    this.stdin.on("end", () => {
      onStdinDone?.(Buffer.concat(this.stdinChunks).toString("utf8"), this);
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    this.emit("exit", null, (typeof signal === "string" ? signal : "SIGTERM") as NodeJS.Signals);
    return true;
  }
}

describe("Codex CLI official runtime", () => {
  it("builds safe argv arrays for plan, ask, yolo, and resume modes", () => {
    assert.deepEqual(
      buildCodexExecArgs({ model: "gpt-5-codex", mode: "ask", permissionMode: "ask" }),
      ["exec", "--json", "--sandbox", "workspace-write", "--model", "gpt-5-codex", "--skip-git-repo-check", "-"],
    );
    assert.deepEqual(
      buildCodexExecArgs({ model: "auto", mode: "plan", permissionMode: "ask" }),
      ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", "-"],
    );
    assert.deepEqual(
      buildCodexExecArgs({ model: "openai/gpt-5", mode: "ask", permissionMode: "yolo" }),
      ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--model", "gpt-5", "--skip-git-repo-check", "-"],
    );
    assert.deepEqual(
      buildCodexExecArgs({ threadId: "thr_123", model: "gpt-5", mode: "ask", permissionMode: "ask" }),
      ["exec", "resume", "thr_123", "--json", "--sandbox", "workspace-write", "--model", "gpt-5", "--skip-git-repo-check", "-"],
    );

    const env = codexOfficialEnvironment("test-openai-key", { HOME: "/var/lib/desk-home" });
    assert.equal(env.OPENAI_API_KEY, "test-openai-key");
    assert.equal(env.NO_COLOR, "1");
  });

  it("reports Codex CLI readiness via OPENAI_API_KEY or codex login status", async () => {
    assert.equal(parseCodexVersion("codex-cli 0.42.1"), "0.42.1");
    assert.equal(parseCodexLoginStatus("Logged in using ChatGPT"), true);
    assert.equal(parseCodexLoginStatus("Not logged in"), false);

    const now = () => new Date("2026-08-14T00:00:00.000Z");
    const apiKeyManager = createCodexRuntimeManager("codex", {
      apiKey: "test-openai-key",
      env: {},
      commandRunner: async () => "codex-cli 0.42.1",
      now,
    });
    const apiKeyStatus = await apiKeyManager.status();
    assert.equal(apiKeyStatus.installed, true);
    assert.equal(apiKeyStatus.authenticated, true);
    assert.equal(apiKeyStatus.available, true);
    assert.equal(apiKeyStatus.authMethod, "openai-api-key");

    const loginManager = createCodexRuntimeManager("codex", {
      env: {},
      commandRunner: async (_exec, args) => args[0] === "--version" ? "codex-cli 0.42.1" : "Logged in using ChatGPT",
      now,
    });
    const loginStatus = await loginManager.status();
    assert.equal(loginStatus.authenticated, true);
    assert.equal(loginStatus.authMethod, "codex-login");

    const missingManager = createCodexRuntimeManager("codex", {
      env: {},
      commandRunner: async () => { throw new Error("ENOENT"); },
      now,
    });
    const missingStatus = await missingManager.status();
    assert.equal(missingStatus.installed, false);
    assert.equal(missingStatus.available, false);
  });

  it("gates workspace-write turns behind approval, streams JSONL events, and captures native thread_id for resume", async () => {
    const invocations: Array<{ command: string; args: string[]; stdin: string }> = [];
    const approvals: Array<{ title: string; command?: string }> = [];
    const emitted: Array<{ type: string; payload: unknown }> = [];

    const runner = createCodexAgentRunner({
      codexExecutable: "/usr/local/bin/codex",
      apiKey: "test-openai-key",
      spawnProcess(command, args) {
        return createFakeChild((stdinText, child) => {
          invocations.push({ command, args: [...args], stdin: stdinText });
          child.stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "thread-abc-1" })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "item.started", item: { id: "cmd-1", type: "command_execution", command: "npm test" } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "item.completed", item: { id: "cmd-1", type: "command_execution", command: "npm test", aggregated_output: "all passed", exit_code: 0 } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "item.completed", item: { id: "msg-1", type: "agent_message", text: "Fixed and verified." } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "turn.completed" })}\n`);
          child.stdout.end();
          child.emit("exit", 0, null);
        });
      },
    });

    let seq = 0;
    const startOptions: AcpRunnerStartOptions = {
      cwd: "/workspace/project",
      sessionId: "desk-codex-1",
      settings: { model: "gpt-5-codex", reasoningEffort: "high", longContext: true, permissionMode: "ask" },
      mode: "ask",
      emit(type, payload) {
        emitted.push({ type, payload });
        return { seq: ++seq, sessionId: "desk-codex-1", emittedAt: new Date().toISOString(), type, payload };
      },
      async requestApproval(request) {
        approvals.push({ title: request.title, command: request.command });
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      },
      signal: new AbortController().signal,
    };

    const session = await runner.start(startOptions);
    const first = await session.prompt("Run tests");
    assert.equal(first.stopReason, "end_turn");
    assert.equal(approvals.length, 1);
    assert.equal(session.acpSessionId, "thread-abc-1");
    assert.equal(invocations[0]?.command, "/usr/local/bin/codex");
    assert.equal(invocations[0]?.stdin, "Run tests");

    assert.ok(emitted.some((e) => e.type === "tool.started" && (e.payload as { toolCallId: string }).toolCallId === "cmd-1"));
    assert.ok(emitted.some((e) => e.type === "tool.output_delta"));
    assert.ok(emitted.some((e) => e.type === "tool.completed" && (e.payload as { status: string }).status === "completed"));
    assert.ok(emitted.some((e) => e.type === "timeline.agent_text_delta" && (e.payload as { text: string }).text === "Fixed and verified."));
    assert.ok(emitted.some((e) => e.type === "timeline.agent_text_done"));

    // Second turn resumes the captured thread_id automatically, and plan mode runs read-only without mutating approval.
    await session.setMode("plan");
    await session.prompt("Inspect architecture");
    assert.equal(approvals.length, 1);
    assert.equal(invocations[1]?.args[0], "exec");
    assert.equal(invocations[1]?.args[1], "resume");
    assert.equal(invocations[1]?.args[2], "thread-abc-1");
    assert.ok(invocations[1]?.args.includes("read-only"));

    await session.dispose();
  });

  it("cancels cleanly and does not spawn when approval is denied", async () => {
    let spawned = 0;
    let liveChild: FakeChild | undefined;
    const runner = createCodexAgentRunner({
      spawnProcess() {
        spawned += 1;
        liveChild = createFakeChild();
        return liveChild;
      },
    });

    const deniedSession = await runner.start({
      cwd: "/workspace/project",
      sessionId: "codex-deny",
      settings: { model: "gpt-5-codex", reasoningEffort: "medium", longContext: false, permissionMode: "ask" },
      mode: "ask",
      emit(type, payload) {
        return { seq: 1, sessionId: "codex-deny", emittedAt: new Date().toISOString(), type, payload };
      },
      async requestApproval() {
        return { outcome: { outcome: "selected", optionId: "reject_once" } };
      },
      signal: new AbortController().signal,
    });
    const deniedResult = await deniedSession.prompt("Modify code");
    assert.equal(deniedResult.stopReason, "cancelled");
    assert.equal(spawned, 0);

    const cancelSession = await runner.start({
      cwd: "/workspace/project",
      sessionId: "codex-cancel",
      settings: { model: "gpt-5-codex", reasoningEffort: "medium", longContext: false, permissionMode: "ask" },
      mode: "plan",
      emit(type, payload) {
        return { seq: 1, sessionId: "codex-cancel", emittedAt: new Date().toISOString(), type, payload };
      },
      async requestApproval() {
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      },
      signal: new AbortController().signal,
    });
    const turn = cancelSession.prompt("Long read-only plan");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await cancelSession.cancel();
    const cancelResult = await turn;
    assert.equal(cancelResult.stopReason, "cancelled");
    assert.ok(liveChild?.killedSignals.includes("SIGTERM"));
    await cancelSession.dispose();
  });
});
