import { randomUUID } from "node:crypto";
import {
  ClientSafeError,
  MLX_DEFAULT_MODELS,
  OLLAMA_DEFAULT_MODELS,
  redactForClient,
  validateCopilotMode,
  validateSessionSettings,
  type CopilotMode,
  type RuntimeAdapterStatus,
  type SessionModelOption,
  type SessionSettings,
} from "@nas-copilot-desk/core";
import type { AcpRunner, AcpRunnerStartOptions, RunningAcpSession } from "@nas-copilot-desk/acp-adapter";
import {
  safeFetchJson,
  safeFetchStream,
  validateLocalLlmUrl,
  type LookupFn,
  type ValidatedEndpoint,
} from "./ssrf-guard.js";

export type LocalLlmKind = "ollama" | "mlx";

export interface LocalLlmConfig {
  enabled: boolean;
  baseUrl: string;
  models?: string[];
  allowPrivateHosts?: boolean;
  lookup?: LookupFn;
  timeoutMs?: number;
  probeTimeoutMs?: number;
  maxHistoryTurns?: number;
  now?: () => Date;
}

export interface LocalLlmRuntimeManager {
  status(refresh?: boolean): Promise<RuntimeAdapterStatus>;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
export const DEFAULT_MLX_BASE_URL = "http://127.0.0.1:8080/v1";

const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_STREAM_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_HISTORY_TURNS = 24;
const STATUS_CACHE_MS = 15_000;
const MAX_NON_STREAM_BODY_BYTES = 2 * 1024 * 1024;

export function createOllamaRuntimeManager(config: LocalLlmConfig | undefined): LocalLlmRuntimeManager {
  return createLocalLlmRuntimeManager("ollama", config);
}

export function createMlxRuntimeManager(config: LocalLlmConfig | undefined): LocalLlmRuntimeManager {
  return createLocalLlmRuntimeManager("mlx", config);
}

export function createOllamaRunner(config: LocalLlmConfig): AcpRunner {
  return createLocalLlmRunner("ollama", config);
}

export function createMlxRunner(config: LocalLlmConfig): AcpRunner {
  return createLocalLlmRunner("mlx", config);
}

function createLocalLlmRuntimeManager(
  kind: LocalLlmKind,
  config: LocalLlmConfig | undefined,
): LocalLlmRuntimeManager {
  const now = config?.now ?? (() => new Date());
  const probeTimeoutMs = config?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let cached: RuntimeAdapterStatus | undefined;

  return {
    async status(refresh = false) {
      if (!refresh && cached && now().getTime() - Date.parse(cached.checkedAt) < STATUS_CACHE_MS) {
        return structuredClone(cached);
      }
      const checkedAt = now().toISOString();
      if (!config?.enabled) {
        cached = {
          id: kind,
          installed: false,
          authenticated: false,
          available: false,
          detail: kind === "ollama"
            ? "Enable with DESK_OLLAMA_ENABLED=1 or DESK_OLLAMA_BASE_URL."
            : "Enable with DESK_MLX_ENABLED=1 or DESK_MLX_BASE_URL.",
          checkedAt,
        };
        return structuredClone(cached);
      }

      const rawBaseUrl = config.baseUrl?.trim() || (kind === "ollama" ? DEFAULT_OLLAMA_BASE_URL : DEFAULT_MLX_BASE_URL);
      let endpoint: ValidatedEndpoint;
      try {
        endpoint = await validateLocalLlmUrl(rawBaseUrl, {
          allowPrivateHosts: config.allowPrivateHosts,
          lookup: config.lookup,
        });
      } catch (error) {
        cached = {
          id: kind,
          installed: false,
          authenticated: false,
          available: false,
          detail: redactForClient(error instanceof Error ? error.message : "Local LLM endpoint blocked by SSRF guard."),
          checkedAt,
        };
        return structuredClone(cached);
      }

      try {
        const discovered = kind === "ollama"
          ? await discoverOllamaModels(endpoint, probeTimeoutMs)
          : await discoverMlxModels(endpoint, probeTimeoutMs);
        const models = mergeLocalModels(kind, discovered, config.models);
        cached = {
          id: kind,
          installed: true,
          authenticated: true,
          available: true,
          authMethod: config.allowPrivateHosts ? "local-lan" : "local-loopback",
          accountLabel: kind === "ollama" ? "Ollama" : "Apple Silicon MLX",
          endpointLabel: endpoint.origin,
          availableModels: models.length,
          models,
          detail: `${endpoint.origin} · ${models.length} model${models.length === 1 ? "" : "s"}`,
          checkedAt,
        };
        return structuredClone(cached);
      } catch (error) {
        cached = {
          id: kind,
          installed: false,
          authenticated: false,
          available: false,
          endpointLabel: endpoint.origin,
          detail: redactForClient(
            error instanceof Error
              ? error.message
              : `${kind === "ollama" ? "Ollama" : "Apple Silicon MLX"} is not reachable at ${endpoint.origin}.`,
          ),
          checkedAt,
        };
        return structuredClone(cached);
      }
    },
  };
}

function createLocalLlmRunner(kind: LocalLlmKind, config: LocalLlmConfig): AcpRunner {
  const maxHistoryTurns = Math.max(1, config.maxHistoryTurns ?? DEFAULT_MAX_HISTORY_TURNS);
  const timeoutMs = config.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
  const rawBaseUrl = config.baseUrl?.trim() || (kind === "ollama" ? DEFAULT_OLLAMA_BASE_URL : DEFAULT_MLX_BASE_URL);
  const fallbackModels = mergeLocalModels(kind, [], config.models);

  return {
    async start(startOptions) {
      if (startOptions.signal.aborted) {
        throw new Error(`${localLabel(kind)} startup was cancelled.`);
      }
      if (!config.enabled) {
        throw new ClientSafeError(503, "local_llm_disabled", `${localLabel(kind)} is not enabled.`);
      }

      const runtimeSessionId = startOptions.previousAcpSessionId ?? `${kind}-${randomUUID()}`;
      let currentModel = resolveLocalModel(kind, startOptions.settings.model, fallbackModels);
      let currentMode = startOptions.mode;
      let disposed = false;
      let activeAbort: AbortController | undefined;
      const history: ChatMessage[] = [];

      const onSessionAbort = () => {
        activeAbort?.abort();
      };
      startOptions.signal.addEventListener("abort", onSessionAbort);

      const runTurn = async (text: string): Promise<{ stopReason: string }> => {
        if (disposed) throw new Error(`${localLabel(kind)} session is closed.`);
        if (activeAbort) throw new Error(`A ${localLabel(kind)} turn is already running.`);
        if (startOptions.signal.aborted) {
          startOptions.emit("timeline.agent_text_done", { stopReason: "cancelled" });
          return { stopReason: "cancelled" };
        }

        const turnAbort = new AbortController();
        activeAbort = turnAbort;
        const messageId = `${kind}-${randomUUID().slice(0, 8)}`;

        try {
          const endpoint = await validateLocalLlmUrl(rawBaseUrl, {
            allowPrivateHosts: config.allowPrivateHosts,
            lookup: config.lookup,
          });

          const messages = [
            { role: "system", content: localSystemPrompt(currentMode) },
            ...history,
            { role: "user", content: text },
          ];

          const path = kind === "ollama"
            ? "/api/chat"
            : mlxEndpointSubPath(endpoint, "/chat/completions");

          const streamResult = await safeFetchStream(endpoint, {
            method: "POST",
            path,
            headers: {
              "content-type": "application/json",
              accept: kind === "ollama" ? "application/x-ndjson, application/json" : "text/event-stream, application/json",
            },
            body: JSON.stringify({
              model: currentModel,
              stream: true,
              messages,
            }),
            signal: turnAbort.signal,
            timeoutMs,
          });

          try {
            const outcome = kind === "ollama"
              ? await consumeOllamaNdjson(streamResult.response, startOptions.emit, messageId)
              : await consumeMlxResponse(
                  streamResult.response,
                  String(streamResult.headers["content-type"] ?? ""),
                  startOptions.emit,
                  messageId,
                );

            if (turnAbort.signal.aborted || startOptions.signal.aborted) {
              startOptions.emit("timeline.agent_text_done", { stopReason: "cancelled" });
              return { stopReason: "cancelled" };
            }

            appendBoundedTurn(history, text, outcome.assistantText, maxHistoryTurns);
            startOptions.emit("timeline.agent_text_done", { stopReason: outcome.stopReason });
            return { stopReason: outcome.stopReason };
          } finally {
            streamResult.close();
          }
        } catch (error) {
          if (turnAbort.signal.aborted || startOptions.signal.aborted) {
            startOptions.emit("timeline.agent_text_done", { stopReason: "cancelled" });
            return { stopReason: "cancelled" };
          }
          if (error instanceof ClientSafeError) throw error;
          throw new Error(redactForClient(error instanceof Error ? error.message : `${localLabel(kind)} request failed.`));
        } finally {
          if (activeAbort === turnAbort) activeAbort = undefined;
        }
      };

      const session: RunningAcpSession = {
        acpSessionId: runtimeSessionId,
        resumeAttempted: Boolean(startOptions.previousAcpSessionId),
        contextResumed: false,
        resumeStatus: startOptions.previousAcpSessionId ? "unsupported" : "none",
        async setModel(model) {
          const safeModel = validateSessionSettings({ ...startOptions.settings, model }).model;
          currentModel = resolveLocalModel(kind, safeModel, fallbackModels);
          startOptions.log?.({ event: `${kind}.session.model_set`, model: currentModel });
        },
        async setMode(mode) {
          currentMode = validateCopilotMode(mode);
          startOptions.log?.({ event: `${kind}.session.mode_set`, mode: currentMode });
        },
        prompt: runTurn,
        async compact(focus) {
          if (disposed) throw new Error(`${localLabel(kind)} session is closed.`);
          const keepMessages = Math.min(history.length, 8);
          if (history.length > keepMessages) {
            history.splice(0, history.length - keepMessages);
          }
          const detail = focus?.trim() ? ` Focus noted: ${redactForClient(focus.trim())}.` : "";
          startOptions.emit("timeline.agent_text_delta", {
            text: `Compacted local session history to the latest ${Math.floor(history.length / 2)} turns.${detail}\n`,
            messageId: `${kind}-compact`,
          });
          startOptions.emit("timeline.agent_text_done", { stopReason: "end_turn" });
          return { stopReason: "end_turn" };
        },
        async cancel() {
          activeAbort?.abort();
        },
        async dispose() {
          disposed = true;
          activeAbort?.abort();
          history.length = 0;
          startOptions.signal.removeEventListener("abort", onSessionAbort);
        },
      };

      return session;
    },
  };
}

async function discoverOllamaModels(
  endpoint: ValidatedEndpoint,
  timeoutMs: number,
): Promise<SessionModelOption[]> {
  const result = await safeFetchJson<{ models?: Array<{ name?: string; model?: string }> }>(endpoint, {
    method: "GET",
    path: "/api/tags",
    timeoutMs,
  });
  const items = Array.isArray(result.data?.models) ? result.data.models : [];
  const seen = new Set<string>();
  const models: SessionModelOption[] = [];
  for (const item of items) {
    const id = (item?.name ?? item?.model ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: id, runtimes: ["ollama"] });
  }
  return models;
}

async function discoverMlxModels(
  endpoint: ValidatedEndpoint,
  timeoutMs: number,
): Promise<SessionModelOption[]> {
  const result = await safeFetchJson<{ data?: Array<{ id?: string }> }>(endpoint, {
    method: "GET",
    path: mlxEndpointSubPath(endpoint, "/models"),
    timeoutMs,
  });
  const items = Array.isArray(result.data?.data) ? result.data.data : [];
  const seen = new Set<string>();
  const models: SessionModelOption[] = [];
  for (const item of items) {
    const id = (item?.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: id, runtimes: ["mlx"] });
  }
  return models;
}

async function consumeOllamaNdjson(
  stream: NodeJS.ReadableStream,
  emit: AcpRunnerStartOptions["emit"],
  messageId: string,
): Promise<{ assistantText: string; stopReason: string }> {
  let buffer = "";
  let assistantText = "";
  let stopReason = "end_turn";

  const handleLine = (rawLine: string): boolean => {
    const trimmed = rawLine.trim();
    if (!trimmed) return false;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      parsed = value as Record<string, unknown>;
    } catch {
      return false;
    }

    if (typeof parsed.error === "string" && parsed.error.trim()) {
      throw new ClientSafeError(502, "ollama_stream_error", redactForClient(parsed.error.trim()));
    }
    const message = asRecord(parsed.message);
    if (typeof message.content === "string" && message.content.length > 0) {
      const safe = redactForClient(message.content);
      assistantText += safe;
      emit("timeline.agent_text_delta", { text: safe, messageId });
    }
    if (parsed.done === true) {
      if (typeof parsed.done_reason === "string" && parsed.done_reason !== "stop") {
        stopReason = parsed.done_reason;
      }
      return true;
    }
    return false;
  };

  for await (const chunk of stream) {
    buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (handleLine(line)) return { assistantText, stopReason };
    }
  }
  if (buffer.trim()) {
    handleLine(buffer);
  }
  return { assistantText, stopReason };
}

async function consumeMlxResponse(
  stream: NodeJS.ReadableStream,
  contentType: string,
  emit: AcpRunnerStartOptions["emit"],
  messageId: string,
): Promise<{ assistantText: string; stopReason: string }> {
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > MAX_NON_STREAM_BODY_BYTES) {
        throw new ClientSafeError(502, "upstream_response_too_large", "MLX response exceeded size limit.");
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks, total).toString("utf8");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new ClientSafeError(502, "upstream_invalid_json", "MLX endpoint returned invalid JSON.");
    }
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = asRecord(choices[0]);
    const message = asRecord(first.message);
    const text = typeof message.content === "string" ? redactForClient(message.content) : "";
    if (text) emit("timeline.agent_text_delta", { text, messageId });
    const stopReason = typeof first.finish_reason === "string" && first.finish_reason !== "stop"
      ? first.finish_reason
      : "end_turn";
    return { assistantText: text, stopReason };
  }

  let buffer = "";
  let assistantText = "";
  let stopReason = "end_turn";

  const handleData = (payload: string): boolean => {
    const trimmed = payload.trim();
    if (!trimmed) return false;
    if (trimmed === "[DONE]") return true;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      parsed = value as Record<string, unknown>;
    } catch {
      return false;
    }
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = asRecord(choices[0]);
    const delta = asRecord(first.delta);
    if (typeof delta.content === "string" && delta.content.length > 0) {
      const safe = redactForClient(delta.content);
      assistantText += safe;
      emit("timeline.agent_text_delta", { text: safe, messageId });
    }
    if (typeof first.finish_reason === "string" && first.finish_reason) {
      stopReason = first.finish_reason === "stop" ? "end_turn" : first.finish_reason;
    }
    return false;
  };

  for await (const chunk of stream) {
    buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      if (handleData(line.slice(5))) return { assistantText, stopReason };
    }
  }
  if (buffer.startsWith("data:")) {
    handleData(buffer.slice(5));
  }
  return { assistantText, stopReason };
}

function mlxEndpointSubPath(endpoint: ValidatedEndpoint, subPath: "/models" | "/chat/completions"): string {
  const basePath = endpoint.url.pathname.replace(/\/+$/, "");
  return basePath.endsWith("/v1") ? subPath : `/v1${subPath}`;
}

function mergeLocalModels(
  kind: LocalLlmKind,
  discovered: SessionModelOption[],
  configured?: string[],
): SessionModelOption[] {
  const byId = new Map<string, SessionModelOption>();
  for (const item of discovered) {
    byId.set(item.id, item);
  }
  for (const raw of configured ?? []) {
    const id = raw.trim();
    if (!id || byId.has(id)) continue;
    byId.set(id, { id, label: id, runtimes: [kind] });
  }
  if (byId.size === 0) {
    const defaults = kind === "ollama" ? OLLAMA_DEFAULT_MODELS : MLX_DEFAULT_MODELS;
    return structuredClone(defaults);
  }
  return [...byId.values()];
}

function resolveLocalModel(
  kind: LocalLlmKind,
  requested: SessionSettings["model"],
  fallbackModels: SessionModelOption[],
): string {
  const stripped = kind === "ollama"
    ? requested.replace(/^ollama\//i, "")
    : requested;
  if (stripped && stripped !== "auto") return stripped;
  return fallbackModels[0]?.id ?? (kind === "ollama" ? "qwen2.5-coder:32b" : "mlx-community/Qwen2.5-Coder-32B-Instruct-4bit");
}

function localSystemPrompt(mode: CopilotMode): string {
  if (mode === "plan") {
    return "You are a local coding assistant running in read-only planning mode. Provide clear, concrete engineering plans without claiming to execute shell commands or modify files directly.";
  }
  return "You are a local coding assistant running in safe chat/code-review mode without implicit shell or filesystem execution. Provide direct, accurate technical answers and patches.";
}

function appendBoundedTurn(
  history: ChatMessage[],
  userText: string,
  assistantText: string,
  maxTurns: number,
): void {
  history.push({ role: "user", content: userText });
  if (assistantText) {
    history.push({ role: "assistant", content: assistantText });
  }
  const maxMessages = maxTurns * 2;
  if (history.length > maxMessages) {
    history.splice(0, history.length - maxMessages);
  }
}

function localLabel(kind: LocalLlmKind): string {
  return kind === "ollama" ? "Ollama" : "Apple Silicon MLX";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
