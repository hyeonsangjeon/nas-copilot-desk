import { randomUUID } from "node:crypto";
import {
  BYOK_ANTHROPIC_DEFAULT_MODELS,
  BYOK_OPENAI_DEFAULT_MODELS,
  ClientSafeError,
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
  safeFetchStream,
  validateExternalByokUrl,
  type ValidatedEndpoint,
} from "./ssrf-guard.js";

export type ByokProviderKind = "byok-openai" | "byok-anthropic";

export interface ByokAdapterConfig {
  baseUrl: string;
  apiKey: string;
  models?: string[];
  validateUrl?: (rawUrl: string) => Promise<ValidatedEndpoint>;
  timeoutMs?: number;
  maxHistoryTurns?: number;
  now?: () => Date;
}

export interface ByokRuntimeManager {
  status(refresh?: boolean): Promise<RuntimeAdapterStatus>;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

const DEFAULT_MAX_HISTORY_TURNS = 24;
const DEFAULT_BYOK_TIMEOUT_MS = 120_000;
const ANTHROPIC_API_VERSION = "2023-06-01";
const ANTHROPIC_MAX_TOKENS = 4_096;
const MAX_NON_STREAM_BODY_BYTES = 2 * 1024 * 1024;

export function createByokOpenAiRunner(config: ByokAdapterConfig): AcpRunner {
  return createByokRunner("byok-openai", config);
}

export function createByokAnthropicRunner(config: ByokAdapterConfig): AcpRunner {
  return createByokRunner("byok-anthropic", config);
}

export function createByokRuntimeManager(
  kind: ByokProviderKind,
  config: ByokAdapterConfig | undefined,
): ByokRuntimeManager {
  const now = config?.now ?? (() => new Date());

  return {
    async status() {
      const checkedAt = now().toISOString();
      if (!config?.apiKey?.trim()) {
        return {
          id: kind,
          installed: true,
          authenticated: false,
          available: false,
          detail: kind === "byok-openai"
            ? "Set DESK_OPENAI_API_KEY to enable OpenAI-compatible BYOK."
            : "Set DESK_ANTHROPIC_API_KEY to enable Anthropic-compatible BYOK.",
          checkedAt,
        };
      }

      let endpointLabel: string;
      try {
        endpointLabel = new URL(config.baseUrl).origin;
      } catch {
        return {
          id: kind,
          installed: true,
          authenticated: false,
          available: false,
          detail: "Configured BYOK base URL is invalid.",
          checkedAt,
        };
      }

      const models = buildByokModelOptions(kind, config.models);
      return {
        id: kind,
        installed: true,
        authenticated: true,
        available: true,
        authMethod: kind === "byok-openai" ? "openai-api-key" : "anthropic-api-key",
        accountLabel: kind === "byok-openai" ? "OpenAI BYOK" : "Anthropic BYOK",
        endpointLabel,
        availableModels: models.length,
        models,
        detail: `${endpointLabel} · ${models.length} models`,
        checkedAt,
      };
    },
  };
}

function createByokRunner(kind: ByokProviderKind, config: ByokAdapterConfig): AcpRunner {
  const validateUrl = config.validateUrl ?? validateExternalByokUrl;
  const maxHistoryTurns = Math.max(1, config.maxHistoryTurns ?? DEFAULT_MAX_HISTORY_TURNS);
  const timeoutMs = config.timeoutMs ?? DEFAULT_BYOK_TIMEOUT_MS;
  const modelOptions = buildByokModelOptions(kind, config.models);

  return {
    async start(startOptions) {
      if (startOptions.signal.aborted) {
        throw new Error(`${byokLabel(kind)} startup was cancelled.`);
      }
      if (!config.apiKey?.trim()) {
        throw new ClientSafeError(409, "byok_not_configured", `${byokLabel(kind)} API key is not configured.`);
      }

      const runtimeSessionId = startOptions.previousAcpSessionId ?? `${kind}-${randomUUID()}`;
      let currentModel = resolveByokModel(kind, startOptions.settings.model, modelOptions);
      let currentMode = startOptions.mode;
      let disposed = false;
      let activeAbort: AbortController | undefined;
      const history: ChatMessage[] = [];

      const onSessionAbort = () => {
        activeAbort?.abort();
      };
      startOptions.signal.addEventListener("abort", onSessionAbort);

      const scrub = (value: string) => scrubApiKey(value, config.apiKey);

      const runTurn = async (text: string): Promise<{ stopReason: string }> => {
        if (disposed) throw new Error(`${byokLabel(kind)} session is closed.`);
        if (activeAbort) throw new Error(`A ${byokLabel(kind)} turn is already running.`);
        if (startOptions.signal.aborted) {
          startOptions.emit("timeline.agent_text_done", { stopReason: "cancelled" });
          return { stopReason: "cancelled" };
        }

        const turnAbort = new AbortController();
        activeAbort = turnAbort;
        const messageId = `${kind}-${randomUUID().slice(0, 8)}`;

        try {
          const endpoint = await validateUrl(config.baseUrl);
          const { path, headers, body } = kind === "byok-openai"
            ? buildOpenAiRequest(endpoint, config.apiKey, currentModel, currentMode, history, text)
            : buildAnthropicRequest(endpoint, config.apiKey, currentModel, currentMode, history, text);

          const streamResult = await safeFetchStream(endpoint, {
            method: "POST",
            path,
            headers,
            body: JSON.stringify(body),
            signal: turnAbort.signal,
            timeoutMs,
          });

          try {
            const contentType = String(streamResult.headers["content-type"] ?? "").toLowerCase();
            const isEventStream = contentType.includes("text/event-stream");
            const outcome = isEventStream
              ? await consumeSseStream(kind, streamResult.response, startOptions.emit, messageId, scrub)
              : await consumeJsonResponse(kind, streamResult.response, startOptions.emit, messageId, scrub);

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
          if (error instanceof ClientSafeError) {
            throw new ClientSafeError(error.statusCode, error.code, scrub(error.message));
          }
          throw new Error(scrub(error instanceof Error ? error.message : `${byokLabel(kind)} request failed.`));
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
          currentModel = resolveByokModel(kind, safeModel, modelOptions);
          startOptions.log?.({ event: `${kind}.session.model_set`, model: currentModel });
        },
        async setMode(mode) {
          currentMode = validateCopilotMode(mode);
          startOptions.log?.({ event: `${kind}.session.mode_set`, mode: currentMode });
        },
        prompt: runTurn,
        async compact(focus) {
          if (disposed) throw new Error(`${byokLabel(kind)} session is closed.`);
          const keepMessages = Math.min(history.length, 8);
          if (history.length > keepMessages) {
            history.splice(0, history.length - keepMessages);
          }
          const detail = focus?.trim() ? ` Focus noted: ${redactForClient(focus.trim())}.` : "";
          startOptions.emit("timeline.agent_text_delta", {
            text: `Compacted conversation history to the latest ${Math.floor(history.length / 2)} turns.${detail}\n`,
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

function buildOpenAiRequest(
  _endpoint: ValidatedEndpoint,
  apiKey: string,
  model: string,
  mode: CopilotMode,
  history: ChatMessage[],
  userText: string,
): { path: string; headers: Record<string, string>; body: Record<string, unknown> } {
  return {
    path: "/chat/completions",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
    },
    body: {
      model,
      stream: true,
      messages: [
        { role: "system", content: byokSystemPrompt(mode) },
        ...history,
        { role: "user", content: userText },
      ],
    },
  };
}

function buildAnthropicRequest(
  endpoint: ValidatedEndpoint,
  apiKey: string,
  model: string,
  mode: CopilotMode,
  history: ChatMessage[],
  userText: string,
): { path: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const basePath = endpoint.url.pathname.replace(/\/+$/, "");
  const path = basePath.endsWith("/v1") ? "/messages" : "/v1/messages";
  return {
    path,
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_API_VERSION,
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
    },
    body: {
      model,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      stream: true,
      system: byokSystemPrompt(mode),
      messages: [
        ...history,
        { role: "user", content: userText },
      ],
    },
  };
}

async function consumeSseStream(
  kind: ByokProviderKind,
  stream: NodeJS.ReadableStream,
  emit: AcpRunnerStartOptions["emit"],
  messageId: string,
  scrub: (value: string) => string,
): Promise<{ assistantText: string; stopReason: string }> {
  let buffer = "";
  let assistantText = "";
  let stopReason = "end_turn";

  const handleDataLine = (payload: string): boolean => {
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

    if (kind === "byok-openai") {
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const first = asRecord(choices[0]);
      const delta = asRecord(first.delta);
      if (typeof delta.content === "string" && delta.content.length > 0) {
        const safe = scrub(delta.content);
        assistantText += safe;
        emit("timeline.agent_text_delta", { text: safe, messageId });
      }
      if (typeof first.finish_reason === "string" && first.finish_reason) {
        stopReason = first.finish_reason === "stop" ? "end_turn" : first.finish_reason;
      }
      return false;
    }

    // Anthropic Messages SSE protocol
    const eventType = typeof parsed.type === "string" ? parsed.type : "";
    if (eventType === "content_block_delta") {
      const delta = asRecord(parsed.delta);
      if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
        const safe = scrub(delta.text);
        assistantText += safe;
        emit("timeline.agent_text_delta", { text: safe, messageId });
      } else if (delta.type === "thinking_delta") {
        emit("timeline.reasoning", { status: "active" });
      }
      return false;
    }
    if (eventType === "message_delta") {
      const delta = asRecord(parsed.delta);
      if (typeof delta.stop_reason === "string" && delta.stop_reason) {
        stopReason = delta.stop_reason;
      }
      return false;
    }
    if (eventType === "message_stop") {
      return true;
    }
    if (eventType === "error") {
      const errorObj = asRecord(parsed.error);
      const message = typeof errorObj.message === "string" ? errorObj.message : "Anthropic stream error.";
      throw new ClientSafeError(502, "upstream_stream_error", scrub(message));
    }
    return false;
  };

  for await (const chunk of stream) {
    buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      if (handleDataLine(line.slice(5))) {
        return { assistantText, stopReason };
      }
    }
  }

  if (buffer.startsWith("data:")) {
    handleDataLine(buffer.slice(5));
  }

  return { assistantText, stopReason };
}

async function consumeJsonResponse(
  kind: ByokProviderKind,
  stream: NodeJS.ReadableStream,
  emit: AcpRunnerStartOptions["emit"],
  messageId: string,
  scrub: (value: string) => string,
): Promise<{ assistantText: string; stopReason: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_NON_STREAM_BODY_BYTES) {
      throw new ClientSafeError(502, "upstream_response_too_large", "BYOK response exceeded maximum size.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks, total).toString("utf8");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new ClientSafeError(502, "upstream_invalid_json", "BYOK endpoint returned invalid JSON.");
  }

  if (kind === "byok-openai") {
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = asRecord(choices[0]);
    const message = asRecord(first.message);
    const text = typeof message.content === "string" ? scrub(message.content) : "";
    if (text) {
      emit("timeline.agent_text_delta", { text, messageId });
    }
    const finish = typeof first.finish_reason === "string" && first.finish_reason !== "stop"
      ? first.finish_reason
      : "end_turn";
    return { assistantText: text, stopReason: finish };
  }

  const content = Array.isArray(parsed.content) ? parsed.content : [];
  const text = content
    .map((item) => {
      const block = asRecord(item);
      return block.type === "text" && typeof block.text === "string" ? block.text : "";
    })
    .join("");
  const safe = scrub(text);
  if (safe) {
    emit("timeline.agent_text_delta", { text: safe, messageId });
  }
  const stopReason = typeof parsed.stop_reason === "string" && parsed.stop_reason
    ? parsed.stop_reason
    : "end_turn";
  return { assistantText: safe, stopReason };
}

function buildByokModelOptions(kind: ByokProviderKind, configuredModels?: string[]): SessionModelOption[] {
  const defaults = kind === "byok-openai" ? BYOK_OPENAI_DEFAULT_MODELS : BYOK_ANTHROPIC_DEFAULT_MODELS;
  const knownLabels = new Map(defaults.map((item) => [item.id, item.label]));
  const custom = configuredModels?.map((item) => item.trim()).filter(Boolean) ?? [];
  if (custom.length === 0) {
    return structuredClone(defaults);
  }
  return custom.map((id) => ({
    id,
    label: knownLabels.get(id) ?? id,
    runtimes: [kind],
  }));
}

function resolveByokModel(
  kind: ByokProviderKind,
  requested: SessionSettings["model"],
  options: SessionModelOption[],
): string {
  const stripped = kind === "byok-openai"
    ? requested.replace(/^openai\//i, "")
    : requested.replace(/^anthropic\//i, "");
  if (stripped && stripped !== "auto") {
    return kind === "byok-anthropic" ? stripped.replace(/-(\d+)\.(\d+)$/, "-$1-$2") : stripped;
  }
  return options[0]?.id ?? (kind === "byok-openai" ? "gpt-5" : "claude-sonnet-4-5");
}

function byokSystemPrompt(mode: CopilotMode): string {
  if (mode === "plan") {
    return "You are a concise software engineering assistant running in read-only planning mode. Provide clear implementation plans and code review guidance without claiming to execute shell commands or edit files directly.";
  }
  return "You are a concise software engineering assistant running in safe chat/code-review mode without implicit shell or filesystem execution. Provide direct, actionable technical answers and exact patches when helpful.";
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

function scrubApiKey(value: string, apiKey: string): string {
  let result = redactForClient(value);
  const key = apiKey.trim();
  if (key && key.length >= 6) {
    result = result.split(key).join("[redacted-key]");
  }
  return result;
}

function byokLabel(kind: ByokProviderKind): string {
  return kind === "byok-openai" ? "OpenAI-Compatible BYOK" : "Anthropic-Compatible BYOK";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
