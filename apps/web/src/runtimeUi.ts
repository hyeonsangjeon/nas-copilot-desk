import {
  AGENT_RUNTIME_OPTIONS,
  classifyApprovalRisk,
  modelSupportsRuntime,
  type AgentRuntime,
  type AgentRuntimeKind,
  type ApprovalRiskCategory,
  type ApprovalRiskLevel,
  type SessionModelOption,
} from "@nas-copilot-desk/core";
import type { AgentRuntimeAvailability, SessionSnapshot } from "./types.js";

export const RUNTIME_GROUP_ORDER: readonly AgentRuntimeKind[] = ["cli", "byok", "local"];

export const RUNTIME_GROUP_LABELS: Record<AgentRuntimeKind, string> = {
  cli: "CLI Agents",
  byok: "BYOK APIs",
  local: "Local Loopback",
};

export interface RuntimeGroup {
  kind: AgentRuntimeKind;
  label: string;
  runtimes: AgentRuntimeAvailability[];
}

export interface ResolvedApprovalRisk {
  level: ApprovalRiskLevel;
  category: ApprovalRiskCategory;
  label: string;
  summary: string;
  isGitPush: boolean;
  isDestructive: boolean;
}

export type RuntimeSelectionResult =
  | {
      ok: true;
      runtime: AgentRuntime;
      nextModel?: string;
      modelAutoSwitched: boolean;
    }
  | {
      ok: false;
      status: 400 | 409;
      message: string;
    };

export function groupRuntimesByKind(runtimes: AgentRuntimeAvailability[]): RuntimeGroup[] {
  return RUNTIME_GROUP_ORDER
    .map((kind) => ({
      kind,
      label: RUNTIME_GROUP_LABELS[kind],
      runtimes: runtimes.filter((item) => item.kind === kind),
    }))
    .filter((group) => group.runtimes.length > 0);
}

export function runtimeLabel(
  runtime: AgentRuntime,
  runtimes?: AgentRuntimeAvailability[],
): string {
  const fromServer = runtimes?.find((item) => item.id === runtime)?.label;
  if (fromServer) return fromServer;
  return AGENT_RUNTIME_OPTIONS.find((item) => item.id === runtime)?.label ?? runtime;
}

export function runtimeShortLabel(runtime: AgentRuntime): string {
  switch (runtime) {
    case "copilot":
      return "Copilot";
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex CLI";
    case "byok-openai":
      return "OpenAI BYOK";
    case "byok-anthropic":
      return "Anthropic BYOK";
    case "ollama":
      return "Ollama";
    case "mlx":
      return "MLX";
    default:
      return runtime;
  }
}

export function runtimeKindBadge(kind: AgentRuntimeKind): string {
  switch (kind) {
    case "cli":
      return "CLI";
    case "byok":
      return "BYOK";
    case "local":
      return "LOCAL";
  }
}

export function runtimeTransportLabel(runtime: AgentRuntime): string {
  switch (runtime) {
    case "copilot":
      return "ACP stdio";
    case "claude":
      return "Claude Code CLI";
    case "codex":
      return "Codex CLI";
    case "byok-openai":
      return "OpenAI HTTPS";
    case "byok-anthropic":
      return "Anthropic HTTPS";
    case "ollama":
      return "Ollama loopback";
    case "mlx":
      return "MLX loopback";
    default:
      return runtime;
  }
}

export function runtimeTransportDetail(runtime: AgentRuntime): string {
  switch (runtime) {
    case "copilot":
      return "Desk WebSocket -> backend -> Copilot ACP stdio";
    case "claude":
      return "Desk WebSocket -> backend -> Claude Code CLI";
    case "codex":
      return "Desk WebSocket -> backend -> Codex CLI";
    case "byok-openai":
      return "Desk WebSocket -> backend -> OpenAI-compatible HTTPS (BYOK)";
    case "byok-anthropic":
      return "Desk WebSocket -> backend -> Anthropic-compatible HTTPS (BYOK)";
    case "ollama":
      return "Desk WebSocket -> backend -> Ollama loopback (SSRF-guarded)";
    case "mlx":
      return "Desk WebSocket -> backend -> Apple Silicon MLX loopback (SSRF-guarded)";
    default:
      return `Desk WebSocket -> backend -> ${runtime}`;
  }
}

export function modelsForRuntime(
  runtime: AgentRuntime,
  runtimes: AgentRuntimeAvailability[],
  fallbackModels: SessionModelOption[],
  selectedModel?: string,
): SessionModelOption[] {
  const selectedRuntime = runtimes.find((item) => item.id === runtime);
  let rawModels: SessionModelOption[];
  if (selectedRuntime?.models?.length) {
    rawModels = selectedRuntime.models;
  } else {
    const tagged = fallbackModels.filter((model) => model.runtimes.includes(runtime));
    rawModels = tagged.length > 0
      ? tagged
      : fallbackModels.filter((model) => modelSupportsRuntime(model.id, runtime));
  }

  const deduped: SessionModelOption[] = [];
  const seen = new Set<string>();
  for (const model of rawModels) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    deduped.push(model);
  }

  if (selectedModel && !seen.has(selectedModel)) {
    const known = fallbackModels.find((model) => model.id === selectedModel)
      ?? runtimes.flatMap((item) => item.models ?? []).find((model) => model.id === selectedModel);
    deduped.push(known ?? {
      id: selectedModel,
      label: selectedModel,
      runtimes: modelSupportsRuntime(selectedModel, runtime) ? [runtime] : [],
    });
  }

  return deduped;
}

export function defaultModelForRuntime(
  runtime: AgentRuntime,
  runtimes: AgentRuntimeAvailability[],
  fallbackModels: SessionModelOption[],
): string | undefined {
  const candidates = modelsForRuntime(runtime, runtimes, fallbackModels);
  const preferred = candidates.find((model) => model.id !== "auto" && modelSupportsRuntime(model.id, runtime));
  return preferred?.id ?? candidates.find((model) => modelSupportsRuntime(model.id, runtime))?.id ?? candidates[0]?.id;
}

export function findModelLabel(
  modelId: string | undefined,
  runtimes: AgentRuntimeAvailability[] | undefined,
  fallbackModels: SessionModelOption[] | undefined,
  activeRuntime?: AgentRuntime,
): string {
  if (!modelId) return "Auto";
  if (activeRuntime) {
    const activeMatch = runtimes?.find((item) => item.id === activeRuntime)?.models?.find((model) => model.id === modelId);
    if (activeMatch) return activeMatch.label;
  }
  const fallbackMatch = fallbackModels?.find((model) => model.id === modelId);
  if (fallbackMatch) return fallbackMatch.label;
  for (const item of runtimes ?? []) {
    const match = item.models?.find((model) => model.id === modelId);
    if (match) return match.label;
  }
  return modelId;
}

export function resolveRuntimeSelection(input: {
  nextRuntime: AgentRuntime;
  currentModel: string | undefined;
  hasSession: boolean;
  runtimes: AgentRuntimeAvailability[];
  fallbackModels: SessionModelOption[];
}): RuntimeSelectionResult {
  const { nextRuntime, currentModel, hasSession, runtimes, fallbackModels } = input;
  const availability = runtimes.find((item) => item.id === nextRuntime);
  const label = runtimeLabel(nextRuntime, runtimes);

  if (!availability?.available || !availability.authenticated) {
    return {
      ok: false,
      status: 409,
      message: availability?.detail ?? `${label} is not ready.`,
    };
  }

  const runtimeModels = modelsForRuntime(nextRuntime, runtimes, fallbackModels);
  const modelValid = Boolean(currentModel && modelSupportsRuntime(currentModel, nextRuntime));

  if (hasSession) {
    if (!modelValid) {
      const currentLabel = findModelLabel(currentModel, runtimes, fallbackModels);
      return {
        ok: false,
        status: 400,
        message: `Choose a model compatible with ${label} first. ${currentLabel} is not supported by ${label}.`,
      };
    }
    return { ok: true, runtime: nextRuntime, modelAutoSwitched: false };
  }

  const inRuntimeList = Boolean(currentModel && runtimeModels.some((model) => model.id === currentModel));
  if (modelValid && inRuntimeList) {
    return { ok: true, runtime: nextRuntime, modelAutoSwitched: false };
  }

  const nextModel = defaultModelForRuntime(nextRuntime, runtimes, fallbackModels);
  if (!nextModel) {
    return {
      ok: false,
      status: 400,
      message: `No compatible models are available for ${label}.`,
    };
  }
  return {
    ok: true,
    runtime: nextRuntime,
    nextModel,
    modelAutoSwitched: nextModel !== currentModel,
  };
}

export function resolveApprovalRisk(
  approval: NonNullable<SessionSnapshot["pendingApproval"]>,
): ResolvedApprovalRisk {
  const classified = classifyApprovalRisk({
    title: approval.title,
    command: approval.command,
    risk: approval.risk,
  });
  const category = approval.riskCategory ?? classified.category;
  const level = approval.riskLevel ?? classified.level;
  const isGitPush = approval.isGitPush ?? (classified.isGitPush || category === "git_push");
  const label = approval.riskLabel?.trim() || classified.label;
  const summary = approval.risk?.trim() || classified.summary;
  return {
    level,
    category,
    label,
    summary,
    isGitPush,
    isDestructive: classified.isDestructive,
  };
}

export function compactWorktreePath(cwd: string): string {
  const normalized = cwd.replace(/\/+$/, "");
  const worktreeMarker = "/.desk-worktrees/";
  const markerIndex = normalized.indexOf(worktreeMarker);
  if (markerIndex >= 0) {
    return `.desk-worktrees/${normalized.slice(markerIndex + worktreeMarker.length)}`;
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 3) return normalized || "/";
  return `…/${segments.slice(-2).join("/")}`;
}
