import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Options as ClaudeOptions, Query as ClaudeQuery, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AcpRunnerStartOptions } from "@nas-copilot-desk/acp-adapter";
import {
  claudeExecutableOptions,
  claudeModelId,
  claudeOfficialEnvironment,
  claudePermissionMode,
  createClaudeAgentRunner,
  createClaudeNormalizationState,
  createClaudeRuntimeManager,
  describeClaudePermission,
  normalizeClaudeMessage,
  parseClaudeAuthStatus,
  parseClaudeVersion,
} from "./claude-runtime.js";

describe("Claude Code official runtime", () => {
  it("maps Desk models and permissions to official Claude Agent SDK options", () => {
    assert.equal(claudeModelId("auto"), undefined);
    assert.equal(claudeModelId("claude-opus-4.5"), "claude-opus-4-5");
    assert.equal(claudeModelId("claude-sonnet-4.5"), "claude-sonnet-4-5");
    assert.equal(claudeModelId("anthropic/claude-haiku-4.5"), "claude-haiku-4-5");
    assert.throws(() => claudeModelId("gpt-5"), /Claude model/);
    assert.deepEqual(claudeExecutableOptions("/usr/bin/claude"), { pathToClaudeCodeExecutable: "/usr/bin/claude" });
    assert.deepEqual(claudeExecutableOptions("claude"), {});
    const settings = { model: "claude-opus-4.5" as const, reasoningEffort: "max" as const, longContext: true, permissionMode: "ask" as const };
    assert.equal(claudePermissionMode("ask", settings), "default");
    assert.equal(claudePermissionMode("plan", settings), "plan");
    assert.equal(claudePermissionMode("goal", settings), "bypassPermissions");
    assert.equal(claudePermissionMode("ask", { ...settings, permissionMode: "yolo" }), "bypassPermissions");
  });

  it("normalizes streaming text and tool lifecycle without exposing thinking text", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    let seq = 0;
    const emit: AcpRunnerStartOptions["emit"] = (type, payload) => {
      events.push({ type, payload });
      return {
        seq: ++seq,
        sessionId: "test",
        emittedAt: "2026-08-14T00:00:00.000Z",
        type,
        payload,
      };
    };
    const state = createClaudeNormalizationState();
    normalizeClaudeMessage({
      type: "stream_event",
      uuid: "message-1",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "private chain" } },
    } as unknown as SDKMessage, emit, state);
    normalizeClaudeMessage({
      type: "stream_event",
      uuid: "message-1",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello" } },
    } as unknown as SDKMessage, emit, state);
    normalizeClaudeMessage({
      type: "stream_event",
      uuid: "message-1",
      event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "Bash" } },
    } as unknown as SDKMessage, emit, state);
    normalizeClaudeMessage({
      type: "user",
      uuid: "message-2",
      message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] },
    } as unknown as SDKMessage, emit, state);

    assert.deepEqual(events.map((event) => event.type), [
      "timeline.reasoning",
      "timeline.agent_text_delta",
      "tool.started",
      "tool.completed",
    ]);
    assert.equal(JSON.stringify(events).includes("private chain"), false);
  });

  it("preserves official Anthropic API key and Claude CLI credentials without injecting any proxy", () => {
    assert.equal(parseClaudeVersion("2.1.232 (Claude Code)"), "2.1.232");
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: "/var/lib/desk-home",
      ANTHROPIC_API_KEY: "test-existing-anthropic-key",
      CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-session",
    };

    const preserved = claudeOfficialEnvironment(undefined, baseEnv);
    assert.equal(preserved.ANTHROPIC_API_KEY, "test-existing-anthropic-key");
    assert.equal(preserved.CLAUDE_CODE_OAUTH_TOKEN, "test-oauth-session");
    assert.equal(preserved.ANTHROPIC_BASE_URL, undefined);
    assert.equal(preserved.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(preserved.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");

    const overridden = claudeOfficialEnvironment("test-configured-key", { HOME: "/var/lib/desk-home" });
    assert.equal(overridden.ANTHROPIC_API_KEY, "test-configured-key");
    assert.equal(overridden.ANTHROPIC_BASE_URL, undefined);
  });

  it("reports official Anthropic API key and Claude CLI login readiness independently of Copilot", async () => {
    const now = () => new Date("2026-08-14T00:00:00.000Z");

    const apiKeyManager = createClaudeRuntimeManager("claude", {
      apiKey: "test-official-key",
      env: {},
      commandRunner: async (_exec, args) => {
        if (args[0] === "--version") return "2.1.232 (Claude Code)";
        throw new Error("should not call auth status when apiKey is set");
      },
      now,
    });
    const apiKeyStatus = await apiKeyManager.status();
    assert.equal(apiKeyStatus.installed, true);
    assert.equal(apiKeyStatus.authenticated, true);
    assert.equal(apiKeyStatus.authMethod, "anthropic-api-key");
    assert.equal(apiKeyStatus.accountLabel, "Anthropic API Key");
    assert.notEqual(apiKeyStatus.authMethod, "github-copilot");

    const cliLoginManager = createClaudeRuntimeManager("claude", {
      env: {},
      commandRunner: async (_exec, args) => {
        if (args[0] === "--version") return "2.1.232 (Claude Code)";
        if (args[0] === "auth" && args[1] === "status") {
          return JSON.stringify({ loggedIn: true, subscriptionType: "max" });
        }
        throw new Error("unexpected args");
      },
      now,
    });
    const cliStatus = await cliLoginManager.status();
    assert.equal(cliStatus.installed, true);
    assert.equal(cliStatus.authenticated, true);
    assert.equal(cliStatus.authMethod, "claude-login");
    assert.equal(cliStatus.subscriptionType, "max");
    assert.equal(cliStatus.accountLabel, "Claude Code");

    const unauthManager = createClaudeRuntimeManager("claude", {
      env: {},
      commandRunner: async (_exec, args) => {
        if (args[0] === "--version") return "2.1.232 (Claude Code)";
        return "Not logged in";
      },
      now,
    });
    const unauthStatus = await unauthManager.status();
    assert.equal(unauthStatus.installed, true);
    assert.equal(unauthStatus.authenticated, false);
    assert.equal(unauthStatus.authMethod, undefined);

    assert.deepEqual(parseClaudeAuthStatus("Logged in via claude.ai"), { authenticated: true });
    assert.deepEqual(parseClaudeAuthStatus("Not logged in"), { authenticated: false });
  });

  it("wires canUseTool approval callback, streams turns, and falls back cleanly on resume failure", async () => {
    const capturedOptions: ClaudeOptions[] = [];
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const approvalCalls: Array<{ title: string; command?: string }> = [];
    let attempt = 0;

    const runner = createClaudeAgentRunner({
      apiKey: "test-official-key",
      env: { PATH: "/usr/bin" },
      queryFactory({ prompt, options }) {
        attempt += 1;
        capturedOptions.push(options ?? {});
        const failInit = attempt === 1;
        const iterator = (async function* () {
          if (failInit) return;
          for await (const _msg of prompt as AsyncIterable<unknown>) {
            yield {
              type: "stream_event",
              uuid: "m1",
              event: { type: "content_block_delta", delta: { type: "text_delta", text: "Official Claude reply" } },
            } as unknown as SDKMessage;
            yield {
              type: "result",
              uuid: "m1",
              is_error: false,
              stop_reason: "end_turn",
              result: "Official Claude reply",
            } as unknown as SDKMessage;
          }
        })();
        return {
          [Symbol.asyncIterator]: () => iterator,
          async initializationResult() {
            if (failInit) throw new Error("stale resume id");
            return { models: [{ value: "claude-sonnet-4-5" }], commands: [], agents: [] };
          },
          async setModel() {},
          async setPermissionMode() {},
          async interrupt() {},
          close() {},
        } as unknown as ClaudeQuery;
      },
    });

    let seq = 0;
    const session = await runner.start({
      cwd: "/workspace/project",
      sessionId: "desk-1",
      previousAcpSessionId: "stale-claude-id",
      settings: { model: "claude-sonnet-4.5", reasoningEffort: "high", longContext: true, permissionMode: "ask" },
      mode: "ask",
      emit(type, payload) {
        emitted.push({ type, payload });
        return { seq: ++seq, sessionId: "desk-1", emittedAt: new Date().toISOString(), type, payload };
      },
      async requestApproval(request) {
        approvalCalls.push({ title: request.title, command: request.command });
        return request.command === "npm test"
          ? { outcome: { outcome: "selected", optionId: "allow_once" } }
          : { outcome: { outcome: "selected", optionId: "reject_once" } };
      },
      signal: new AbortController().signal,
    });

    assert.equal(attempt, 2);
    assert.equal(session.resumeAttempted, true);
    assert.equal(session.contextResumed, false);
    assert.equal(session.resumeStatus, "failed");
    assert.equal(capturedOptions[1]?.env?.ANTHROPIC_API_KEY, "test-official-key");
    assert.equal(capturedOptions[1]?.env?.ANTHROPIC_BASE_URL, undefined);

    const canUseTool = capturedOptions[1]?.canUseTool;
    assert.ok(canUseTool);
    const allowed = await canUseTool("Bash", { command: "npm test" }, {
      signal: new AbortController().signal,
      toolUseID: "t1",
      requestId: "req-1",
    });
    assert.ok(allowed);
    assert.equal(allowed.behavior, "allow");
    const denied = await canUseTool("Bash", { command: "git push origin main" }, {
      signal: new AbortController().signal,
      toolUseID: "t2",
      requestId: "req-2",
    });
    assert.ok(denied);
    assert.equal(denied.behavior, "deny");
    assert.equal(approvalCalls.length, 2);

    const result = await session.prompt("Say hi");
    assert.equal(result.stopReason, "end_turn");
    assert.ok(emitted.some((e) => e.type === "timeline.agent_text_delta" && (e.payload as { text: string }).text === "Official Claude reply"));
    assert.ok(emitted.some((e) => e.type === "timeline.agent_text_done"));
    await session.dispose();
  });

  it("turns Claude tool requests into bounded Desk approvals", () => {
    const request = describeClaudePermission(
      "Bash",
      { command: "npm test", ignored: "secret" },
      { title: "Run tests", description: "Executes a workspace command" },
    );
    assert.equal(request.command, "npm test");
    assert.equal(request.title, "Run tests");
    assert.deepEqual(request.options?.map((option) => option.optionId), ["allow_once", "reject_once"]);
    assert.equal(JSON.stringify(request).includes("ignored"), false);
  });
});

