import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import {
  query as sdkQuery,
  type Options as ClaudeOptions,
  type Query as ClaudeQuery,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  BYOK_ANTHROPIC_DEFAULT_MODELS,
  ClientSafeError,
  redactForClient,
  validateCopilotMode,
  validateSessionSettings,
  type ClaudeRuntimeStatus,
  type CopilotMode,
  type SessionSettings,
} from "@nas-copilot-desk/core";
import type {
  AcpRunner,
  AcpRunnerStartOptions,
  NormalizedPermissionRequest,
  RunningAcpSession,
} from "@nas-copilot-desk/acp-adapter";

const execFileAsync = promisify(execFile);
const CLAUDE_STATUS_CACHE_MS = 30_000;

export type ClaudeQueryFactory = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: ClaudeOptions;
}) => ClaudeQuery;

export interface ClaudeRuntimeManager {
  status(refresh?: boolean): Promise<ClaudeRuntimeStatus>;
}

export interface ClaudeRuntimeCommandRunner {
  (executable: string, args: string[]): Promise<string>;
}

export interface ClaudeRuntimeManagerOptions {
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  commandRunner?: ClaudeRuntimeCommandRunner;
  now?: () => Date;
}

export interface ClaudeAgentRunnerOptions {
  claudeExecutable?: string;
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  queryFactory?: ClaudeQueryFactory;
}

export function createClaudeAgentRunner(options: ClaudeAgentRunnerOptions = {}): AcpRunner {
  const queryFactory = options.queryFactory ?? sdkQuery;
  return {
    async start(startOptions) {
      try {
        return await startClaudeSession(queryFactory, startOptions, options);
      } catch (error) {
        if (!startOptions.previousAcpSessionId || startOptions.signal.aborted) throw error;
        startOptions.log?.({
          event: "claude.session.resume_failed",
          runtimeSessionId: startOptions.previousAcpSessionId,
          error: error instanceof Error ? redactForClient(error.message) : "unknown",
        });
        return markClaudeResumeFallback(await startClaudeSession(queryFactory, {
          ...startOptions,
          previousAcpSessionId: undefined,
        }, options));
      }
    },
  };
}

async function startClaudeSession(
  queryFactory: ClaudeQueryFactory,
  options: AcpRunnerStartOptions,
  runnerOptions: ClaudeAgentRunnerOptions,
): Promise<RunningAcpSession> {
  if (options.signal.aborted) throw new Error("Claude Code startup was cancelled.");

  const runtimeSessionId = options.previousAcpSessionId ?? randomUUID();
  const input = new AsyncInputQueue<SDKUserMessage>();
  const abortController = new AbortController();
  const permissionMode = claudePermissionMode(options.mode, options.settings);
  const query = queryFactory({
    prompt: input,
    options: {
      abortController,
      cwd: options.cwd,
      ...(options.previousAcpSessionId
        ? { resume: options.previousAcpSessionId }
        : { sessionId: runtimeSessionId }),
      model: claudeModelId(options.settings.model),
      effort: options.settings.reasoningEffort,
      thinking: { type: "adaptive" },
      permissionMode,
      allowDangerouslySkipPermissions: permissionMode === "bypassPermissions",
      canUseTool: createClaudePermissionHandler(options),
      tools: { type: "preset", preset: "claude_code" },
      settingSources: ["user", "project", "local"],
      includePartialMessages: true,
      includeHookEvents: true,
      forwardSubagentText: true,
      agentProgressSummaries: true,
      persistSession: true,
      ...claudeExecutableOptions(runnerOptions.claudeExecutable),
      env: claudeOfficialEnvironment(runnerOptions.apiKey, runnerOptions.env),
    },
  });

  let disposed = false;
  let currentMode = options.mode;
  let pendingTurn: PendingTurn | undefined;
  const normalizationState = createClaudeNormalizationState();
  const onAbort = () => {
    abortController.abort();
    query.close();
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  const consume = (async () => {
    try {
      for await (const message of query) {
        normalizeClaudeMessage(message, options.emit, normalizationState);
        if (message.type !== "result") continue;
        const turn = pendingTurn;
        pendingTurn = undefined;
        if (!turn) continue;
        options.emit("timeline.agent_text_done", {
          stopReason: message.stop_reason ?? (message.is_error ? "error" : "end_turn"),
        });
        if (message.is_error) {
          const details = "errors" in message && Array.isArray(message.errors)
            ? message.errors.join("\n")
            : "result" in message && typeof message.result === "string"
              ? message.result
              : `Claude Code turn failed${message.terminal_reason ? ` (${message.terminal_reason})` : ""}.`;
          turn.reject(new Error(redactForClient(details)));
        } else {
          turn.resolve({ stopReason: message.stop_reason ?? "end_turn" });
        }
      }
      pendingTurn?.reject(new Error("Claude Code session ended before the turn completed."));
      pendingTurn = undefined;
    } catch (error) {
      pendingTurn?.reject(error instanceof Error ? error : new Error("Claude Code session failed."));
      pendingTurn = undefined;
      if (!disposed && !options.signal.aborted) throw error;
    }
  })();
  consume.catch((error) => {
    options.log?.({
      event: "claude.session.stream_failed",
      runtimeSessionId,
      error: error instanceof Error ? redactForClient(error.message) : "unknown",
    });
  });

  try {
    const initialized = await query.initializationResult();
    options.log?.({
      event: options.previousAcpSessionId ? "claude.session.resumed" : "claude.session.started",
      runtimeSessionId,
      model: initialized.models.find((model) => model.value === claudeModelId(options.settings.model))?.value
        ?? claudeModelId(options.settings.model),
      permissionMode,
      commands: initialized.commands.length,
      agents: initialized.agents.length,
    });
  } catch (error) {
    disposed = true;
    input.close();
    query.close();
    options.signal.removeEventListener("abort", onAbort);
    throw error;
  }

  const sendPrompt = (text: string): Promise<{ stopReason: string }> => {
    if (disposed) return Promise.reject(new Error("Claude Code session is closed."));
    if (pendingTurn) return Promise.reject(new Error("A Claude Code turn is already running."));
    normalizationState.textEmitted = false;
    normalizationState.toolByIndex.clear();
    const result = new Promise<{ stopReason: string }>((resolve, reject) => {
      pendingTurn = { resolve, reject };
    });
    input.push(createClaudeUserMessage(runtimeSessionId, text));
    return result;
  };

  return {
    acpSessionId: runtimeSessionId,
    resumeAttempted: Boolean(options.previousAcpSessionId),
    contextResumed: Boolean(options.previousAcpSessionId),
    resumeStatus: options.previousAcpSessionId ? "resumed" : "none",
    async setModel(model) {
      const safeModel = validateSessionSettings({ ...options.settings, model }).model;
      await query.setModel(claudeModelId(safeModel));
      options.log?.({ event: "claude.session.model_set", model: safeModel });
    },
    async setMode(mode) {
      currentMode = validateCopilotMode(mode);
      await query.setPermissionMode(claudePermissionMode(currentMode, options.settings));
      options.log?.({ event: "claude.session.mode_set", mode: currentMode });
    },
    prompt: sendPrompt,
    compact(focus) {
      const detail = focus?.trim();
      return sendPrompt(detail ? `/compact ${detail}` : "/compact");
    },
    async cancel() {
      await query.interrupt();
    },
    async dispose() {
      disposed = true;
      input.close();
      query.close();
      options.signal.removeEventListener("abort", onAbort);
      pendingTurn?.reject(new Error("Claude Code session was stopped."));
      pendingTurn = undefined;
      await consume.catch(() => undefined);
    },
  };
}

export function claudeOfficialEnvironment(
  apiKey?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const explicitKey = apiKey?.trim();
  if (explicitKey) {
    env.ANTHROPIC_API_KEY = explicitKey;
  }
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  env.CLAUDE_AGENT_SDK_CLIENT_APP = "nas-copilot-desk";
  return env;
}

function markClaudeResumeFallback(session: RunningAcpSession): RunningAcpSession {
  return {
    ...session,
    resumeAttempted: true,
    contextResumed: false,
    resumeStatus: "failed",
  };
}

interface PendingTurn {
  resolve: (result: { stopReason: string }) => void;
  reject: (error: Error) => void;
}

export interface ClaudeNormalizationState {
  textEmitted: boolean;
  toolByIndex: Map<number, { id: string; title: string }>;
}

export function createClaudeNormalizationState(): ClaudeNormalizationState {
  return { textEmitted: false, toolByIndex: new Map() };
}

export function normalizeClaudeMessage(
  message: SDKMessage,
  emit: AcpRunnerStartOptions["emit"],
  state: ClaudeNormalizationState,
): void {
  if (message.type === "stream_event") {
    const event = message.event as unknown as Record<string, unknown>;
    if (event.type === "content_block_delta") {
      const delta = asRecord(event.delta);
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        state.textEmitted = true;
        emit("timeline.agent_text_delta", {
          text: redactForClient(delta.text),
          messageId: message.uuid,
        });
      } else if (delta.type === "thinking_delta") {
        emit("timeline.reasoning", { status: "active" });
      }
      return;
    }
    if (event.type === "content_block_start") {
      const block = asRecord(event.content_block);
      const index = typeof event.index === "number" ? event.index : state.toolByIndex.size;
      if (block.type === "tool_use") {
        const id = typeof block.id === "string" ? block.id : `claude-tool-${message.uuid}-${index}`;
        const title = typeof block.name === "string" ? block.name : "Claude tool";
        state.toolByIndex.set(index, { id, title });
        emit("tool.started", {
          toolCallId: id,
          title: redactForClient(title),
          kind: claudeToolKind(title),
          status: "in_progress",
        });
      }
    }
    return;
  }

  if (message.type === "user") {
    const content = asRecord(message.message).content;
    if (!Array.isArray(content)) return;
    for (const item of content) {
      const block = asRecord(item);
      if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      emit("tool.completed", {
        toolCallId: block.tool_use_id,
        status: block.is_error === true ? "failed" : "completed",
      });
    }
    return;
  }

  if (
    message.type === "result"
    && !state.textEmitted
    && !message.is_error
    && "result" in message
    && message.result.trim()
  ) {
    state.textEmitted = true;
    emit("timeline.agent_text_delta", {
      text: redactForClient(message.result),
      messageId: message.uuid,
    });
    return;
  }

  if (message.type === "system" && message.subtype === "task_progress") {
    emit("tool.output_delta", {
      toolCallId: message.tool_use_id,
      text: redactForClient(message.summary ?? message.description),
    });
  }
}

function createClaudePermissionHandler(options: AcpRunnerStartOptions): NonNullable<ClaudeOptions["canUseTool"]> {
  return async (toolName, input, details) => {
    const request = describeClaudePermission(toolName, input, details);
    const response = await options.requestApproval(request);
    if (response.outcome.outcome === "selected" && response.outcome.optionId === "allow_once") {
      return { behavior: "allow", updatedInput: input };
    }
    return { behavior: "deny", message: "The operator denied this tool request." };
  };
}

export function describeClaudePermission(
  toolName: string,
  input: Record<string, unknown>,
  details: { title?: string; displayName?: string; description?: string; decisionReason?: string; blockedPath?: string },
): NormalizedPermissionRequest {
  const command = typeof input.command === "string" ? input.command : undefined;
  const candidatePath = [input.file_path, input.path, details.blockedPath]
    .find((value): value is string => typeof value === "string" && Boolean(value));
  return {
    title: redactForClient(details.title ?? details.displayName ?? `Claude wants to use ${toolName}`),
    command: command ? redactForClient(command) : undefined,
    cwd: candidatePath ? redactForClient(candidatePath) : undefined,
    risk: redactForClient(details.description ?? details.decisionReason ?? "Claude Agent requires operator approval."),
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
  };
}

export function claudeModelId(model: SessionSettings["model"]): string | undefined {
  if (model === "auto") return undefined;
  const stripped = model.replace(/^anthropic\//i, "");
  if (!stripped.toLowerCase().startsWith("claude-")) {
    throw new ClientSafeError(400, "claude_model_required", "Claude Code requires a Claude model.");
  }
  return stripped.replace(/-(\d+)\.(\d+)$/, "-$1-$2");
}

export function claudeExecutableOptions(executable?: string): Pick<ClaudeOptions, "pathToClaudeCodeExecutable"> {
  return executable && path.isAbsolute(executable)
    ? { pathToClaudeCodeExecutable: executable }
    : {};
}

export function claudePermissionMode(mode: CopilotMode, settings: SessionSettings): "default" | "plan" | "bypassPermissions" {
  if (mode === "plan") return "plan";
  if (mode === "goal" || settings.permissionMode === "yolo") return "bypassPermissions";
  return "default";
}

function createClaudeUserMessage(sessionId: string, text: string): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    shouldQuery: true,
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKUserMessage;
}

function claudeToolKind(toolName: string): string {
  const normalized = toolName.toLowerCase();
  if (normalized === "bash") return "execute";
  if (normalized === "read" || normalized === "grep" || normalized === "glob") return "read";
  if (normalized === "edit" || normalized === "write") return "edit";
  if (normalized === "agent" || normalized === "task") return "agent";
  return "other";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

class AsyncInputQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    if (this.closed) throw new Error("Claude input stream is closed.");
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.values.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        const value = this.values.shift();
        if (value !== undefined) return { value, done: false };
        if (this.closed) return { value: undefined, done: true };
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

export function createClaudeRuntimeManager(
  executable: string,
  options: ClaudeRuntimeManagerOptions = {},
): ClaudeRuntimeManager {
  const commandRunner = options.commandRunner ?? createClaudeCommandRunner();
  const now = options.now ?? (() => new Date());
  const baseEnv = options.env ?? process.env;
  let cached: ClaudeRuntimeStatus | undefined;

  return {
    async status(refresh = false) {
      if (!refresh && cached && now().getTime() - Date.parse(cached.checkedAt) < CLAUDE_STATUS_CACHE_MS) {
        return cached;
      }
      const checkedAt = now().toISOString();
      let versionOutput: string;
      try {
        versionOutput = await commandRunner(executable, ["--version"]);
      } catch {
        cached = { installed: false, authenticated: false, checkedAt };
        return cached;
      }

      let version: string;
      try {
        version = parseClaudeVersion(versionOutput);
      } catch {
        cached = { installed: false, authenticated: false, checkedAt };
        return cached;
      }

      const hasApiKey = Boolean(options.apiKey?.trim() || baseEnv.ANTHROPIC_API_KEY?.trim());
      if (hasApiKey) {
        cached = {
          installed: true,
          authenticated: true,
          currentVersion: version,
          authMethod: "anthropic-api-key",
          accountLabel: "Anthropic API Key",
          availableModels: BYOK_ANTHROPIC_DEFAULT_MODELS.length,
          checkedAt,
        };
        return cached;
      }

      try {
        const authOutput = await commandRunner(executable, ["auth", "status"]);
        const parsedAuth = parseClaudeAuthStatus(authOutput);
        if (parsedAuth.authenticated) {
          cached = {
            installed: true,
            authenticated: true,
            currentVersion: version,
            authMethod: "claude-login",
            ...(parsedAuth.subscriptionType ? { subscriptionType: parsedAuth.subscriptionType } : {}),
            accountLabel: "Claude Code",
            availableModels: BYOK_ANTHROPIC_DEFAULT_MODELS.length,
            checkedAt,
          };
          return cached;
        }
      } catch {
        // Unauthenticated or unsupported `claude auth status` falls through cleanly.
      }

      cached = {
        installed: true,
        authenticated: false,
        currentVersion: version,
        availableModels: 0,
        checkedAt,
      };
      return cached;
    },
  };
}

export function parseClaudeAuthStatus(output: string): {
  authenticated: boolean;
  subscriptionType?: string;
} {
  const trimmed = output.trim();
  if (!trimmed) return { authenticated: false };
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const loggedIn = parsed.loggedIn === true || parsed.authenticated === true;
      if (!loggedIn) return { authenticated: false };
      const subscriptionType = typeof parsed.subscriptionType === "string" && parsed.subscriptionType.trim()
        ? parsed.subscriptionType.trim()
        : undefined;
      return { authenticated: true, subscriptionType };
    }
  } catch {
    // Plain-text output fallback below.
  }

  if (/\b(?:not\s+logged\s+in|logged\s+out|unauthenticated|no\s+credentials|login\s+required)\b/i.test(trimmed)) {
    return { authenticated: false };
  }
  if (/\b(?:logged\s+in|authenticated|claude\.ai|oauth|active\s+session)\b/i.test(trimmed)) {
    return { authenticated: true };
  }
  return { authenticated: false };
}

export function parseClaudeVersion(output: string): string {
  const match = output.match(/\b(\d+\.\d+\.\d+)\b/);
  if (!match) throw new Error("Claude Code version could not be read.");
  return match[1];
}

function createClaudeCommandRunner(): ClaudeRuntimeCommandRunner {
  return async (executable, args) => {
    const result = await execFileAsync(executable, args, {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
    });
    return `${result.stdout}${result.stderr}`;
  };
}
