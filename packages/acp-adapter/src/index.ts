import * as acp from "@agentclientprotocol/sdk";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  redactForClient,
  redactJsonForClient,
  sessionSettingsToCopilotArgs,
  validateCopilotMode,
  validateSessionSettings,
  type CopilotMode,
  type DeskEvent,
  type SessionSettings,
} from "@nas-copilot-desk/core";

export interface AcpSessionUpdate {
  sessionUpdate?: string;
  content?: {
    type?: string;
    text?: string;
  };
  messageId?: string;
  toolCallId?: string;
  title?: string | null;
  kind?: string | null;
  status?: string | null;
  locations?: Array<{ path?: string | null }>;
  entries?: Array<{ title?: string; content?: string; status?: string }>;
  rawOutput?: unknown;
}

export interface AcpPermissionRequest {
  sessionId?: string;
  options?: Array<{
    optionId?: string;
    name?: string;
    kind?: string;
  }>;
  toolCall?: {
    toolCallId?: string;
    title?: string | null;
    rawInput?: unknown;
    locations?: Array<{ path?: string | null }> | null;
  };
}

export interface NormalizedPermissionRequest {
  title: string;
  command?: string;
  cwd?: string;
  risk: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export interface AcpRunnerStartOptions {
  cwd: string;
  sessionId: string;
  previousAcpSessionId?: string;
  settings: SessionSettings;
  mode: CopilotMode;
  emit: <TType extends string, TPayload>(type: TType, payload: TPayload) => DeskEvent<TType, TPayload>;
  requestApproval: (request: NormalizedPermissionRequest) => Promise<{
    outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string };
  }>;
  signal: AbortSignal;
  log?: (record: Record<string, unknown>) => void;
}

export type AcpResumeStatus = "none" | "resumed" | "unsupported" | "failed";

export interface RunningAcpSession {
  readonly acpSessionId: string;
  readonly resumeAttempted: boolean;
  readonly contextResumed: boolean;
  readonly resumeStatus: AcpResumeStatus;
  setModel(model: SessionSettings["model"]): Promise<void>;
  setMode(mode: CopilotMode): Promise<void>;
  prompt(text: string): Promise<{ stopReason: string }>;
  compact(focus?: string): Promise<{ stopReason: string }>;
  cancel(): Promise<void>;
  dispose(): Promise<void>;
}

export interface AcpRunner {
  start(options: AcpRunnerStartOptions): Promise<RunningAcpSession>;
}

const MAX_TOOL_OUTPUT_TEXT_LENGTH = 4_000;
const DEFAULT_ACP_RESUME_TIMEOUT_MS = 60_000;

export class AcpResumeTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Copilot context resume exceeded ${timeoutMs}ms.`);
    this.name = "AcpResumeTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export function normalizeAcpSessionUpdate(
  update: AcpSessionUpdate,
  next: <TType extends string, TPayload>(
    type: TType,
    payload: TPayload,
  ) => DeskEvent<TType, TPayload>,
): DeskEvent | undefined {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      if (update.content?.type === "text" && typeof update.content.text === "string") {
        return next("timeline.agent_text_delta", {
          text: redactForClient(update.content.text),
          messageId: update.messageId,
        });
      }
      break;
    case "agent_thought_chunk":
      if (update.content?.type === "text" && typeof update.content.text === "string") {
        return next("timeline.reasoning", {
          status: "active",
        });
      }
      break;
    case "tool_call":
      return next("tool.started", {
        toolCallId: update.toolCallId ?? "unknown",
        title: redactForClient(update.title ?? "Tool call"),
        kind: update.kind ?? "other",
        status: update.status ?? "pending",
        path: firstPath(update.locations),
      });
    case "tool_call_update":
      if (update.rawOutput !== undefined) {
        next("tool.output_delta", {
          toolCallId: update.toolCallId,
          text: truncateToolOutput(JSON.stringify(redactJsonForClient(update.rawOutput))),
        });
      }
      return next("tool.completed", {
        toolCallId: update.toolCallId ?? "unknown",
        status: update.status ?? "completed",
        title: update.title ? redactForClient(update.title) : undefined,
      });
    case "plan":
    case "plan_update":
      return next("plan.updated", {
        entries:
          update.entries?.map((entry) => ({
            title: redactForClient(entry.title ?? entry.content ?? "Plan item"),
            status: entry.status,
          })) ?? [],
      });
    default:
      return next("tool.output_delta", {
        text: truncateToolOutput(`ACP update: ${update.sessionUpdate ?? "unknown"}`),
      });
  }

  return undefined;
}

export function truncateToolOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_TEXT_LENGTH) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT_TEXT_LENGTH)}\n[truncated tool output]`;
}

export function describePermissionRequest(request: AcpPermissionRequest): NormalizedPermissionRequest {
  const rawInput = request.toolCall?.rawInput;
  const rawObject = rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : {};
  const command = typeof rawObject.command === "string" ? rawObject.command : undefined;
  const cwd = typeof rawObject.cwd === "string" ? rawObject.cwd : undefined;
  const title =
    request.toolCall?.title ??
    request.options?.find((option) => option.name)?.name ??
    "Permission request";

  return {
    title: redactForClient(title),
    command: command ? redactForClient(command) : undefined,
    cwd: cwd ? redactForClient(cwd) : firstPath(request.toolCall?.locations),
    risk: "Requires explicit operator approval before the ACP adapter continues.",
    options:
      request.options?.map((option) => ({
        optionId: option.optionId ?? option.name ?? option.kind ?? "option",
        name: option.name ?? option.kind ?? "Option",
        kind: option.kind ?? "unknown",
      })) ?? [],
  };
}

export function createMockAcpRunner(delayMs = 25): AcpRunner {
  return {
    async start(options) {
      let cancelled = false;
      return {
        acpSessionId: `mock-${options.sessionId}`,
        resumeAttempted: Boolean(options.previousAcpSessionId),
        contextResumed: Boolean(options.previousAcpSessionId),
        resumeStatus: options.previousAcpSessionId ? "resumed" : "none",
        async setModel() {},
        async setMode() {},
        async prompt(text) {
          options.emit("session.status", { status: "streaming" });
          await wait(delayMs, options.signal);
          if (cancelled) return { stopReason: "cancelled" };

          options.emit("timeline.agent_text_delta", {
            text: `Mock Copilot received: ${redactForClient(text)}\n`,
            messageId: "mock-message-1",
          });
          options.emit("tool.started", {
            toolCallId: "mock-read",
            title: "Read workspace context",
            kind: "read",
            status: "in_progress",
            path: `${options.cwd}/README.md`,
          });
          await wait(delayMs, options.signal);
          options.emit("tool.completed", {
            toolCallId: "mock-read",
            title: "Read workspace context",
            status: "completed",
          });
          options.emit("files.changed", {
            files: [
              { path: "apps/server/src/supervisor.ts", status: "modified" },
              { path: "apps/web/src/App.tsx", status: "modified" },
            ],
          });

          const permission = await options.requestApproval({
            title: "Run deterministic mock command",
            command: "npm test",
            cwd: options.cwd,
            risk: "Exercises approve/deny plumbing without touching the filesystem.",
            options: [
              { optionId: "allow", name: "Allow once", kind: "allow_once" },
              { optionId: "reject", name: "Reject once", kind: "reject_once" },
            ],
          });

          options.emit("timeline.agent_text_delta", {
            text:
              permission.outcome.outcome === "selected"
                ? "Approval was accepted. Continuing the supervised turn.\n"
                : "Approval was denied or cancelled. Stopping before the command.\n",
            messageId: "mock-message-1",
          });
          options.emit("timeline.agent_text_done", { stopReason: "end_turn" });
          return { stopReason: "end_turn" };
        },
        async compact() {
          await wait(delayMs, options.signal);
          options.emit("timeline.agent_text_done", { stopReason: "end_turn" });
          return { stopReason: "end_turn" };
        },
        async cancel() {
          cancelled = true;
        },
        async dispose() {
          cancelled = true;
        },
      };
    },
  };
}

export function createCopilotLaunchArgs(settings: SessionSettings, mode: CopilotMode = "ask"): string[] {
  return [
    ...sessionSettingsToCopilotArgs(settings),
    "--mode",
    copilotCliMode(mode),
    "--no-auto-update",
    "--acp",
    "--stdio",
  ];
}

export function createCopilotAcpRunner(
  executable = "copilot",
  resumeTimeoutMs = DEFAULT_ACP_RESUME_TIMEOUT_MS,
): AcpRunner {
  return {
    async start(options) {
      try {
        return await spawnCopilotSession(executable, options, resumeTimeoutMs);
      } catch (error) {
        if (!(error instanceof AcpResumeTimeoutError)
          || !options.previousAcpSessionId
          || options.signal.aborted) {
          throw error;
        }

        options.log?.({
          event: "copilot.session.resume_fallback_started",
          acpSessionId: options.previousAcpSessionId,
          timeoutMs: error.timeoutMs,
        });
        const freshSession = await spawnCopilotSession(
          executable,
          { ...options, previousAcpSessionId: undefined },
          resumeTimeoutMs,
        );
        return markResumeFallback(freshSession);
      }
    },
  };
}

async function spawnCopilotSession(
  executable: string,
  options: AcpRunnerStartOptions,
  resumeTimeoutMs: number,
): Promise<RunningAcpSession> {
  if (options.signal.aborted) throw new Error("Copilot startup was cancelled.");
  const args = createCopilotLaunchArgs(options.settings, options.mode);
  const child = spawn(executable, args, {
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  options.log?.({
    event: "copilot.spawned",
    model: options.settings.model,
    reasoningEffort: options.settings.reasoningEffort,
    context: options.settings.longContext ? "long_context" : "default",
    mode: options.mode,
    resumeAttempted: Boolean(options.previousAcpSessionId),
  });
  return startCopilotSession(child, options, resumeTimeoutMs);
}

function markResumeFallback(session: RunningAcpSession): RunningAcpSession {
  return {
    acpSessionId: session.acpSessionId,
    resumeAttempted: true,
    contextResumed: false,
    resumeStatus: "failed",
    setModel: (model) => session.setModel(model),
    setMode: (mode) => session.setMode(mode),
    prompt: (text) => session.prompt(text),
    compact: (focus) => session.compact(focus),
    cancel: () => session.cancel(),
    dispose: () => session.dispose(),
  };
}

async function startCopilotSession(
  child: ChildProcessWithoutNullStreams,
  options: AcpRunnerStartOptions,
  resumeTimeoutMs: number,
): Promise<RunningAcpSession> {
  let stderrBytes = 0;
  let childExited = false;
  let terminationStarted = false;
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.byteLength;
  });
  child.on("exit", (code, signal) => {
    childExited = true;
    options.log?.({ event: "copilot.exit", code, signal, stderrBytes });
  });
  const terminateChild = () => {
    if (terminationStarted) return;
    terminationStarted = true;
    child.stdin.end();
    if (!childExited) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (!childExited) child.kill("SIGKILL");
      }, 1_500);
      child.once("exit", () => clearTimeout(killTimer));
    }
  };

  const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(output, input);
  let suppressUpdates = false;
  const connection = new acp.ClientSideConnection(
    () => ({
      async requestPermission(request) {
        return options.requestApproval(describePermissionRequest(request));
      },
      async readTextFile() {
        return { content: "" };
      },
      async writeTextFile() {
        return {};
      },
      async sessionUpdate(notification) {
        if (!suppressUpdates) {
          normalizeAcpSessionUpdate(notification.update as AcpSessionUpdate, options.emit);
        }
      },
    }),
    stream,
  );

  let rejectStartupAbort: ((reason: Error) => void) | undefined;
  const startupAborted = new Promise<never>((_resolve, reject) => {
    rejectStartupAbort = reject;
  });
  const abortStartup = () => {
    terminateChild();
    rejectStartupAbort?.(new Error("Copilot startup was cancelled."));
  };
  options.signal.addEventListener("abort", abortStartup, { once: true });

  let initializeResponse: Awaited<ReturnType<typeof connection.initialize>>;
  let sessionStart: AcpSessionStartResult;
  try {
    if (options.signal.aborted) abortStartup();
    options.log?.({ event: "copilot.initialize_started" });
    initializeResponse = await Promise.race([
      connection.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
        },
      }),
      startupAborted,
    ]);
    options.log?.({
      event: "copilot.initialized",
      loadSessionSupported: initializeResponse.agentCapabilities?.loadSession === true,
    });
    sessionStart = await Promise.race([
      startOrResumeAcpSession(
        connection,
        initializeResponse,
        options.previousAcpSessionId,
        options.cwd,
        options.log,
        (value) => {
          suppressUpdates = value;
        },
        resumeTimeoutMs,
      ),
      startupAborted,
    ]);
  } catch (error) {
    terminateChild();
    throw error;
  } finally {
    options.signal.removeEventListener("abort", abortStartup);
  }
  const sessionResponse = sessionStart.sessionResponse;
  const configState = summarizeConfigState("configOptions" in sessionResponse ? sessionResponse.configOptions : undefined, options.settings);
  options.log?.({
    event: sessionStart.contextResumed
      ? "copilot.session.loaded"
      : "copilot.session.started",
    acpSessionId: sessionResponse.sessionId,
    resumeAttempted: sessionStart.resumeAttempted,
    contextResumed: sessionStart.contextResumed,
    resumeStatus: sessionStart.resumeStatus,
    ...configState,
  });

  let promptInFlight: Promise<{ stopReason: string }> | undefined;
  const sendPrompt = async (text: string): Promise<{ stopReason: string }> => {
    suppressUpdates = false;
    promptInFlight = connection.prompt({
      sessionId: sessionResponse.sessionId,
      prompt: [{ type: "text", text }],
    });
    const response = await promptInFlight;
    options.emit("timeline.agent_text_done", { stopReason: response.stopReason });
    return { stopReason: response.stopReason };
  };

  return {
    acpSessionId: sessionResponse.sessionId,
    resumeAttempted: sessionStart.resumeAttempted,
    contextResumed: sessionStart.contextResumed,
    resumeStatus: sessionStart.resumeStatus,
    async setModel(model) {
      const safeModel = validateSessionSettings({ ...options.settings, model }).model;
      await connection.setSessionConfigOption({
        sessionId: sessionResponse.sessionId,
        configId: "model",
        value: safeModel,
      });
      options.log?.({ event: "copilot.session.model_set", model: safeModel });
    },
    async setMode(mode) {
      const safeMode = validateCopilotMode(mode);
      await connection.setSessionMode({
        sessionId: sessionResponse.sessionId,
        modeId: copilotAcpModeId(safeMode),
      });
      options.log?.({ event: "copilot.session.mode_set", mode: safeMode });
    },
    async prompt(text) {
      return sendPrompt(text);
    },
    async compact(focus) {
      return sendPrompt(createCompactCommand(focus));
    },
    async cancel() {
      await connection.cancel({ sessionId: sessionResponse.sessionId });
      promptInFlight?.catch(() => undefined);
    },
    async dispose() {
      // ClientSideConnection is public but legacy and exposes no close method; closing stdio and the child is the public-safe cleanup boundary.
      terminateChild();
      options.log?.({ event: "copilot.stderr.discarded", stderrBytes });
    },
  };
}

export function createCompactCommand(focus?: string): string {
  const normalized = focus?.trim();
  return normalized ? `/compact ${normalized}` : "/compact";
}

function copilotCliMode(mode: CopilotMode): "interactive" | "plan" | "autopilot" {
  if (mode === "plan") return "plan";
  if (mode === "goal") return "autopilot";
  return "interactive";
}

function copilotAcpModeId(mode: CopilotMode): string {
  const suffix = mode === "ask" ? "agent" : mode === "goal" ? "autopilot" : "plan";
  return `https://agentclientprotocol.com/protocol/session-modes#${suffix}`;
}

export interface AcpSessionStartResult {
  sessionResponse: { sessionId: string; configOptions?: unknown };
  resumeAttempted: boolean;
  contextResumed: boolean;
  resumeStatus: AcpResumeStatus;
}

export interface AcpSessionConnection {
  loadSession(params: { sessionId: string; cwd: string; mcpServers: [] }): Promise<unknown>;
  newSession(params: { cwd: string; mcpServers: [] }): Promise<{ sessionId: string; configOptions?: unknown }>;
}

export async function startOrResumeAcpSession(
  connection: AcpSessionConnection,
  initializeResponse: { agentCapabilities?: { loadSession?: boolean } },
  previousAcpSessionId: string | undefined,
  cwd: string,
  log: ((record: Record<string, unknown>) => void) | undefined,
  setSuppressUpdates: (value: boolean) => void,
  resumeTimeoutMs = DEFAULT_ACP_RESUME_TIMEOUT_MS,
): Promise<AcpSessionStartResult> {
  if (!previousAcpSessionId) {
    return {
      sessionResponse: await connection.newSession({ cwd, mcpServers: [] }),
      resumeAttempted: false,
      contextResumed: false,
      resumeStatus: "none",
    };
  }

  if (initializeResponse.agentCapabilities?.loadSession !== true) {
    log?.({ event: "copilot.session.resume_unsupported", acpSessionId: previousAcpSessionId });
    return {
      sessionResponse: await connection.newSession({ cwd, mcpServers: [] }),
      resumeAttempted: true,
      contextResumed: false,
      resumeStatus: "unsupported",
    };
  }

  setSuppressUpdates(true);
  log?.({
    event: "copilot.session.resume_started",
    acpSessionId: previousAcpSessionId,
    timeoutMs: resumeTimeoutMs,
  });
  try {
    await withTimeout(
      connection.loadSession({ sessionId: previousAcpSessionId, cwd, mcpServers: [] }),
      resumeTimeoutMs,
      () => new AcpResumeTimeoutError(resumeTimeoutMs),
    );
    return {
      sessionResponse: { sessionId: previousAcpSessionId },
      resumeAttempted: true,
      contextResumed: true,
      resumeStatus: "resumed",
    };
  } catch (error) {
    if (error instanceof AcpResumeTimeoutError) {
      log?.({
        event: "copilot.session.resume_timed_out",
        acpSessionId: previousAcpSessionId,
        timeoutMs: error.timeoutMs,
      });
      throw error;
    }
    setSuppressUpdates(false);
    log?.({
      event: "copilot.session.resume_failed",
      acpSessionId: previousAcpSessionId,
      error: error instanceof Error ? redactForClient(error.message) : "unknown",
    });
    return {
      sessionResponse: await connection.newSession({ cwd, mcpServers: [] }),
      resumeAttempted: true,
      contextResumed: false,
      resumeStatus: "failed",
    };
  }
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutError: () => Error,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(timeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function firstPath(locations?: Array<{ path?: string | null }> | null): string | undefined {
  const path = locations?.find((location) => location.path)?.path;
  return path ? redactForClient(path) : undefined;
}

function summarizeConfigState(configOptions: unknown, settings: SessionSettings): Record<string, unknown> {
  if (!Array.isArray(configOptions)) return { configOptionsAdvertised: false };
  const byId = new Map(
    configOptions
      .filter((option): option is Record<string, unknown> => Boolean(option) && typeof option === "object")
      .map((option) => [String(option.id ?? ""), option]),
  );
  const model = byId.get("model");
  const reasoning = byId.get("reasoning_effort");
  return {
    configOptionsAdvertised: true,
    modelConfigPresent: Boolean(model),
    reasoningConfigPresent: Boolean(reasoning),
    modelConfigMatches: optionValue(model) === settings.model,
    reasoningConfigMatches: optionValue(reasoning) === settings.reasoningEffort,
  };
}

function optionValue(option: Record<string, unknown> | undefined): unknown {
  if (!option) return undefined;
  return option.value ?? option.currentValue ?? option.selectedValue;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      },
      { once: true },
    );
  });
}
