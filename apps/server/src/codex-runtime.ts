import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import {
  CODEX_DEFAULT_MODELS,
  ClientSafeError,
  modelSupportsRuntime,
  redactForClient,
  validateCopilotMode,
  validateSessionSettings,
  type CopilotMode,
  type PermissionMode,
  type RuntimeAdapterStatus,
  type SessionSettings,
} from "@nas-copilot-desk/core";
import {
  truncateToolOutput,
  type AcpRunner,
  type AcpRunnerStartOptions,
  type RunningAcpSession,
} from "@nas-copilot-desk/acp-adapter";

const execFileAsync = promisify(execFile);
const CODEX_STATUS_CACHE_MS = 30_000;

export interface CodexRuntimeManager {
  status(refresh?: boolean): Promise<RuntimeAdapterStatus>;
}

export interface CodexCommandRunner {
  (executable: string, args: string[]): Promise<string>;
}

export interface CodexRuntimeManagerOptions {
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  commandRunner?: CodexCommandRunner;
  now?: () => Date;
}

export interface CodexChildProcessLike {
  stdin: Pick<ChildProcessWithoutNullStreams["stdin"], "write" | "end">;
  stdout: Pick<ChildProcessWithoutNullStreams["stdout"], "on">;
  stderr: Pick<ChildProcessWithoutNullStreams["stderr"], "on">;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
}

export type CodexSpawnFn = (
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => CodexChildProcessLike;

export interface CodexAgentRunnerOptions {
  codexExecutable?: string;
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  spawnProcess?: CodexSpawnFn;
}

export interface BuildCodexExecArgsInput {
  threadId?: string;
  model: SessionSettings["model"];
  mode: CopilotMode;
  permissionMode: PermissionMode;
}

export function codexOfficialEnvironment(
  apiKey?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const explicitKey = apiKey?.trim();
  if (explicitKey) {
    env.OPENAI_API_KEY = explicitKey;
  }
  env.NO_COLOR = "1";
  return env;
}

export function buildCodexExecArgs(input: BuildCodexExecArgsInput): string[] {
  const sandboxArgs = input.mode === "plan"
    ? ["--sandbox", "read-only"]
    : input.permissionMode === "yolo"
      ? ["--dangerously-bypass-approvals-and-sandbox"]
      : ["--sandbox", "workspace-write"];

  const normalizedModel = input.model === "auto"
    ? undefined
    : input.model.replace(/^openai\//i, "");
  const modelArgs = normalizedModel ? ["--model", normalizedModel] : [];

  const prefix = input.threadId
    ? ["exec", "resume", input.threadId]
    : ["exec"];

  return [
    ...prefix,
    "--json",
    ...sandboxArgs,
    ...modelArgs,
    "--skip-git-repo-check",
    "-",
  ];
}

export function createCodexAgentRunner(options: CodexAgentRunnerOptions = {}): AcpRunner {
  const executable = options.codexExecutable?.trim() || "codex";
  const spawnProcess: CodexSpawnFn = options.spawnProcess
    ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions));

  return {
    async start(startOptions) {
      if (startOptions.signal.aborted) {
        throw new Error("Codex CLI startup was cancelled.");
      }

      const fallbackId = `codex-${randomUUID()}`;
      let nativeThreadId = startOptions.previousAcpSessionId;
      let currentModel = startOptions.settings.model;
      let currentMode = startOptions.mode;
      let disposed = false;
      let activeTurn = false;
      let cancelRequested = false;
      let activeChild: CodexChildProcessLike | undefined;
      let activeChildExited = false;
      let forceKillTimer: NodeJS.Timeout | undefined;

      const terminateActiveChild = () => {
        if (!activeChild || activeChildExited) return;
        try {
          activeChild.stdin.end();
        } catch {
          // Ignore stdin close errors on already-ending child.
        }
        try {
          activeChild.kill("SIGTERM");
        } catch {
          // Ignore kill errors if process already exited.
        }
        if (!forceKillTimer) {
          const childRef = activeChild;
          forceKillTimer = setTimeout(() => {
            forceKillTimer = undefined;
            if (!activeChildExited && activeChild === childRef) {
              try {
                childRef.kill("SIGKILL");
              } catch {
                // Ignore.
              }
            }
          }, 1_500);
        }
      };

      const onSessionAbort = () => {
        cancelRequested = true;
        terminateActiveChild();
      };
      startOptions.signal.addEventListener("abort", onSessionAbort);

      const redact = (value: string) => redactCodexText(value, options.apiKey);

      const runTurn = async (promptText: string): Promise<{ stopReason: string }> => {
        if (disposed) throw new Error("Codex CLI session is closed.");
        if (activeTurn) throw new Error("A Codex CLI turn is already running.");
        if (startOptions.signal.aborted) {
          startOptions.emit("timeline.agent_text_done", { stopReason: "cancelled" });
          return { stopReason: "cancelled" };
        }

        const args = buildCodexExecArgs({
          threadId: nativeThreadId,
          model: currentModel,
          mode: currentMode,
          permissionMode: startOptions.settings.permissionMode,
        });

        if (currentMode !== "plan" && startOptions.settings.permissionMode !== "yolo") {
          const approval = await startOptions.requestApproval({
            title: "Run Codex CLI turn in workspace-write sandbox",
            command: `${executable} ${args.join(" ")}`,
            cwd: startOptions.cwd,
            risk: "Codex CLI will read and modify files inside the session workspace.",
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          });
          if (approval.outcome.outcome !== "selected" || approval.outcome.optionId !== "allow_once") {
            startOptions.emit("timeline.agent_text_done", { stopReason: "cancelled" });
            return { stopReason: "cancelled" };
          }
        }

        activeTurn = true;
        cancelRequested = false;
        activeChildExited = false;
        const env = codexOfficialEnvironment(options.apiKey, options.env);

        startOptions.log?.({
          event: "codex.exec.started",
          resumed: Boolean(nativeThreadId),
          model: currentModel,
          mode: currentMode,
          permissionMode: startOptions.settings.permissionMode,
        });

        const state = createCodexStreamState();
        let stdoutBuffer = "";
        let stderrBuffer = "";

        try {
          const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
            let child: CodexChildProcessLike;
            try {
              child = spawnProcess(executable, args, {
                cwd: startOptions.cwd,
                env,
                stdio: ["pipe", "pipe", "pipe"],
              });
            } catch (error) {
              reject(error instanceof Error ? error : new Error("Failed to launch Codex CLI."));
              return;
            }
            activeChild = child;

            child.stdout.on("data", (chunk: Buffer | string) => {
              stdoutBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
              const lines = stdoutBuffer.split(/\r?\n/);
              stdoutBuffer = lines.pop() ?? "";
              for (const line of lines) {
                const capturedId = processCodexJsonLine(line, startOptions.emit, state, redact);
                if (capturedId) nativeThreadId = capturedId;
              }
            });

            child.stderr.on("data", (chunk: Buffer | string) => {
              if (stderrBuffer.length < 4_000) {
                stderrBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
              }
            });

            child.once("error", (error: Error) => {
              activeChildExited = true;
              reject(error);
            });

            child.once("exit", (code, signal) => {
              activeChildExited = true;
              if (forceKillTimer) {
                clearTimeout(forceKillTimer);
                forceKillTimer = undefined;
              }
              resolve({ code, signal });
            });

            try {
              child.stdin.write(promptText);
              child.stdin.end();
            } catch {
              // Ignore broken pipe if child exited immediately.
            }
          });

          if (stdoutBuffer.trim()) {
            const capturedId = processCodexJsonLine(stdoutBuffer, startOptions.emit, state, redact);
            if (capturedId) nativeThreadId = capturedId;
          }

          if (cancelRequested || startOptions.signal.aborted) {
            startOptions.emit("timeline.agent_text_done", { stopReason: "cancelled" });
            return { stopReason: "cancelled" };
          }

          if (state.fatalError) {
            startOptions.emit("timeline.agent_text_done", { stopReason: "error" });
            throw new Error(redact(state.fatalError));
          }

          if (exitResult.code !== 0) {
            const detail = stderrBuffer.trim() || `Codex CLI exited with code ${exitResult.code ?? "unknown"}.`;
            startOptions.emit("timeline.agent_text_done", { stopReason: "error" });
            throw new Error(redact(detail));
          }

          startOptions.emit("timeline.agent_text_done", { stopReason: "end_turn" });
          return { stopReason: "end_turn" };
        } finally {
          activeTurn = false;
          activeChild = undefined;
          if (forceKillTimer) {
            clearTimeout(forceKillTimer);
            forceKillTimer = undefined;
          }
        }
      };

      const session: RunningAcpSession = {
        get acpSessionId() {
          return nativeThreadId ?? fallbackId;
        },
        resumeAttempted: Boolean(startOptions.previousAcpSessionId),
        contextResumed: Boolean(startOptions.previousAcpSessionId),
        resumeStatus: startOptions.previousAcpSessionId ? "resumed" : "none",
        async setModel(model) {
          const safeModel = validateSessionSettings({ ...startOptions.settings, model }).model;
          if (!modelSupportsRuntime(safeModel, "codex")) {
            throw new ClientSafeError(400, "model_runtime_mismatch", `Codex CLI cannot use model ${safeModel}.`);
          }
          currentModel = safeModel;
          startOptions.log?.({ event: "codex.session.model_set", model: safeModel });
        },
        async setMode(mode) {
          currentMode = validateCopilotMode(mode);
          startOptions.log?.({ event: "codex.session.mode_set", mode: currentMode });
        },
        prompt: runTurn,
        compact(focus) {
          const detail = focus?.trim();
          const instruction = detail
            ? `Summarize our progress concisely so far, focusing on: ${detail}`
            : "Summarize our progress concisely so far and keep only essential context.";
          return runTurn(instruction);
        },
        async cancel() {
          cancelRequested = true;
          terminateActiveChild();
        },
        async dispose() {
          disposed = true;
          cancelRequested = true;
          terminateActiveChild();
          startOptions.signal.removeEventListener("abort", onSessionAbort);
        },
      };

      return session;
    },
  };
}

export function createCodexRuntimeManager(
  executable = "codex",
  options: CodexRuntimeManagerOptions = {},
): CodexRuntimeManager {
  const commandRunner = options.commandRunner ?? createCodexCommandRunner();
  const now = options.now ?? (() => new Date());
  const baseEnv = options.env ?? process.env;
  let cached: RuntimeAdapterStatus | undefined;

  return {
    async status(refresh = false) {
      if (!refresh && cached && now().getTime() - Date.parse(cached.checkedAt) < CODEX_STATUS_CACHE_MS) {
        return cached;
      }
      const checkedAt = now().toISOString();
      let versionOutput: string;
      try {
        versionOutput = await commandRunner(executable, ["--version"]);
      } catch {
        cached = {
          id: "codex",
          installed: false,
          authenticated: false,
          available: false,
          detail: "Codex CLI is not installed.",
          checkedAt,
        };
        return cached;
      }

      let version: string;
      try {
        version = parseCodexVersion(versionOutput);
      } catch {
        cached = {
          id: "codex",
          installed: false,
          authenticated: false,
          available: false,
          detail: "Codex CLI version could not be determined.",
          checkedAt,
        };
        return cached;
      }

      const hasApiKey = Boolean(options.apiKey?.trim() || baseEnv.OPENAI_API_KEY?.trim());
      if (hasApiKey) {
        cached = {
          id: "codex",
          installed: true,
          authenticated: true,
          available: true,
          currentVersion: version,
          authMethod: "openai-api-key",
          accountLabel: "OpenAI API Key",
          availableModels: CODEX_DEFAULT_MODELS.length,
          models: structuredClone(CODEX_DEFAULT_MODELS),
          detail: `OpenAI API Key · ${CODEX_DEFAULT_MODELS.length} models`,
          checkedAt,
        };
        return cached;
      }

      try {
        const loginOutput = await commandRunner(executable, ["login", "status"]);
        if (parseCodexLoginStatus(loginOutput)) {
          cached = {
            id: "codex",
            installed: true,
            authenticated: true,
            available: true,
            currentVersion: version,
            authMethod: "codex-login",
            accountLabel: "Codex CLI",
            availableModels: CODEX_DEFAULT_MODELS.length,
            models: structuredClone(CODEX_DEFAULT_MODELS),
            detail: `Codex CLI · ${CODEX_DEFAULT_MODELS.length} models`,
            checkedAt,
          };
          return cached;
        }
      } catch {
        // Fall through to unauthenticated status.
      }

      cached = {
        id: "codex",
        installed: true,
        authenticated: false,
        available: false,
        currentVersion: version,
        availableModels: 0,
        detail: "Run 'codex login' or set OPENAI_API_KEY.",
        checkedAt,
      };
      return cached;
    },
  };
}

export function parseCodexVersion(output: string): string {
  const match = output.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  if (!match) throw new Error("Codex CLI version could not be read.");
  return match[1];
}

export function parseCodexLoginStatus(output: string): boolean {
  const trimmed = output.trim();
  if (!trimmed) return false;
  if (/\b(?:not\s+logged\s+in|logged\s+out|unauthenticated|no\s+api\s+key|login\s+required)\b/i.test(trimmed)) {
    return false;
  }
  return /\b(?:logged\s+in|authenticated|using\s+chatgpt|using\s+api\s+key)\b/i.test(trimmed);
}

interface CodexStreamState {
  emittedMessageLength: Map<string, number>;
  fatalError?: string;
}

function createCodexStreamState(): CodexStreamState {
  return { emittedMessageLength: new Map() };
}

export function processCodexJsonLine(
  rawLine: string,
  emit: AcpRunnerStartOptions["emit"],
  state: CodexStreamState,
  redact: (value: string) => string = redactForClient,
): string | undefined {
  const trimmed = rawLine.trim();
  if (!trimmed) return undefined;

  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    parsed = value as Record<string, unknown>;
  } catch {
    return undefined;
  }

  let capturedThreadId: string | undefined;
  if (typeof parsed.thread_id === "string" && parsed.thread_id.trim()) {
    capturedThreadId = parsed.thread_id.trim();
  } else if (typeof parsed.session_id === "string" && parsed.session_id.trim()) {
    capturedThreadId = parsed.session_id.trim();
  }

  const eventType = typeof parsed.type === "string" ? parsed.type : "";
  const item = asRecord(parsed.item);

  switch (eventType) {
    case "thread.started":
    case "session.started":
      return capturedThreadId;

    case "agent_message_delta":
    case "item.delta": {
      const delta = typeof parsed.delta === "string"
        ? parsed.delta
        : typeof item.delta === "string"
          ? item.delta
          : undefined;
      if (delta) {
        const messageId = stringOrFallback(parsed.item_id ?? item.id, "codex-message");
        const prev = state.emittedMessageLength.get(messageId) ?? 0;
        state.emittedMessageLength.set(messageId, prev + delta.length);
        emit("timeline.agent_text_delta", { text: redact(delta), messageId });
      }
      return capturedThreadId;
    }

    case "item.started": {
      const itemType = typeof item.type === "string" ? item.type : "";
      const id = stringOrFallback(item.id, `codex-tool-${randomUUID().slice(0, 8)}`);
      if (itemType === "command_execution") {
        const command = typeof item.command === "string" ? item.command : "Command";
        emit("tool.started", {
          toolCallId: id,
          title: redact(command),
          kind: "execute",
          status: "in_progress",
        });
      } else if (itemType === "file_change") {
        emit("tool.started", {
          toolCallId: id,
          title: "File change",
          kind: "edit",
          status: "in_progress",
        });
      } else if (itemType === "mcp_tool_call") {
        const title = stringOrFallback(item.tool ?? item.server, "MCP tool");
        emit("tool.started", {
          toolCallId: id,
          title: redact(title),
          kind: "other",
          status: "in_progress",
        });
      } else if (itemType === "reasoning") {
        emit("timeline.reasoning", { status: "active" });
      }
      return capturedThreadId;
    }

    case "item.updated": {
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "agent_message" && typeof item.text === "string") {
        const messageId = stringOrFallback(item.id, "codex-message");
        const prev = state.emittedMessageLength.get(messageId) ?? 0;
        if (item.text.length > prev) {
          const chunk = item.text.slice(prev);
          state.emittedMessageLength.set(messageId, item.text.length);
          emit("timeline.agent_text_delta", { text: redact(chunk), messageId });
        }
      }
      return capturedThreadId;
    }

    case "item.completed": {
      const itemType = typeof item.type === "string" ? item.type : "";
      const id = stringOrFallback(item.id, "codex-item");
      if (itemType === "agent_message" && typeof item.text === "string") {
        const prev = state.emittedMessageLength.get(id) ?? 0;
        if (item.text.length > prev) {
          const remaining = item.text.slice(prev);
          state.emittedMessageLength.set(id, item.text.length);
          emit("timeline.agent_text_delta", { text: redact(remaining), messageId: id });
        }
      } else if (itemType === "command_execution") {
        if (typeof item.aggregated_output === "string" && item.aggregated_output.trim()) {
          emit("tool.output_delta", {
            toolCallId: id,
            text: truncateToolOutput(redact(item.aggregated_output)),
          });
        }
        const failed = (typeof item.exit_code === "number" && item.exit_code !== 0) || item.status === "failed";
        emit("tool.completed", {
          toolCallId: id,
          status: failed ? "failed" : "completed",
          title: typeof item.command === "string" ? redact(item.command) : undefined,
        });
      } else if (itemType === "file_change") {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const files = changes
          .map((entry) => {
            const record = asRecord(entry);
            const filePath = typeof record.path === "string" ? redact(record.path) : undefined;
            if (!filePath) return undefined;
            const kind = record.kind === "add" ? "added" : record.kind === "delete" ? "deleted" : "modified";
            return { path: filePath, status: kind as "added" | "modified" | "deleted" };
          })
          .filter((entry): entry is { path: string; status: "added" | "modified" | "deleted" } => Boolean(entry));
        if (files.length > 0) {
          emit("files.changed", { files });
        }
        emit("tool.completed", {
          toolCallId: id,
          status: item.status === "failed" ? "failed" : "completed",
        });
      } else if (itemType === "mcp_tool_call") {
        emit("tool.completed", {
          toolCallId: id,
          status: item.status === "failed" ? "failed" : "completed",
        });
      } else if (itemType === "reasoning") {
        emit("timeline.reasoning", { status: "active" });
      }
      return capturedThreadId;
    }

    case "turn.failed":
    case "error": {
      const errorObj = asRecord(parsed.error);
      const message = typeof parsed.message === "string"
        ? parsed.message
        : typeof errorObj.message === "string"
          ? errorObj.message
          : "Codex CLI reported an error.";
      state.fatalError = redact(message);
      return capturedThreadId;
    }

    default:
      return capturedThreadId;
  }
}

function redactCodexText(value: string, apiKey?: string): string {
  let result = redactForClient(value);
  const key = apiKey?.trim();
  if (key && key.length >= 6) {
    result = result.split(key).join("[redacted-key]");
  }
  return result;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringOrFallback(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function createCodexCommandRunner(): CodexCommandRunner {
  return async (executable, args) => {
    const result = await execFileAsync(executable, args, {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    return `${result.stdout}${result.stderr}`;
  };
}
