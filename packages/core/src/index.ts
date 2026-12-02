import path from "node:path";

export type DeskSessionStatus =
  | "starting"
  | "connected"
  | "streaming"
  | "waiting_for_approval"
  | "reconnecting"
  | "stopped"
  | "completed"
  | "failed";

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "cancelled"
  | "timed_out"
  | "superseded";

export type CopilotModelId = string;

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type PermissionMode = "ask" | "yolo";
export type CopilotMode = "ask" | "plan" | "goal";
export type AgentRuntime =
  | "copilot"
  | "claude"
  | "codex"
  | "byok-openai"
  | "byok-anthropic"
  | "ollama"
  | "mlx";
export type AgentRuntimeKind = "cli" | "byok" | "local";
export type PromptQueueAction = "steer" | "prioritize" | "remove";
export type WorkspaceStrategy = "auto" | "direct" | "worktree";

export type ApprovalRiskCategory = "git_push" | "shell" | "file_write" | "other";
export type ApprovalRiskLevel = "high" | "medium" | "low";

export interface ApprovalRiskAssessment {
  category: ApprovalRiskCategory;
  level: ApprovalRiskLevel;
  label: string;
  summary: string;
  isGitPush: boolean;
  isDestructive: boolean;
}

export interface SessionWorkspace {
  strategy: "direct" | "worktree";
  sourceRoot: string;
  workingRoot: string;
  managed: boolean;
  repositoryRoot?: string;
  worktreeRoot?: string;
  relativePath?: string;
  branch?: string;
  baseBranch?: string;
  baseCommit?: string;
  sourceDirty?: boolean;
  createdAt?: string;
  removedAt?: string;
}

export interface PreviewServiceView {
  previewId: string;
  sessionId: string;
  port: number;
  label: string;
  online: boolean;
  responseMs?: number;
  createdAt: string;
  lastCheckedAt: string;
  openUrl: string;
}

export interface DiscoveredServicePort {
  port: number;
  online: boolean;
  responseMs?: number;
  statusCode?: number;
}

export interface WorkspaceArtifact {
  relativePath: string;
  name: string;
  size: number;
  modifiedAt: string;
  kind: "html" | "image" | "document" | "report" | "data" | "log" | "file";
  previewable: boolean;
  openUrl: string;
}

export interface RuntimeCenterSnapshot {
  previewEnabled: boolean;
  previewOrigin?: string;
  services: PreviewServiceView[];
  ports: DiscoveredServicePort[];
  artifacts: WorkspaceArtifact[];
  refreshedAt: string;
}

export interface DeskPushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface DeliveryCheck {
  name: string;
  status: "pending" | "passed" | "failed" | "skipped" | "unknown";
  link?: string;
}

export interface DeliveryPullRequest {
  number: number;
  url: string;
  state: string;
  draft: boolean;
  mergeState: string;
  headBranch: string;
  baseBranch: string;
}

export interface DeliveryStatus {
  eligible: boolean;
  reason?: string;
  branch?: string;
  baseBranch?: string;
  baseCommit?: string;
  dirtyFiles: number;
  stagedFiles: number;
  untrackedFiles: number;
  ahead: number;
  behind: number;
  remoteConfigured: boolean;
  pushed: boolean;
  ghAvailable: boolean;
  pullRequest?: DeliveryPullRequest;
  checks: DeliveryCheck[];
  checksPassed: boolean;
  mergeConfirmation?: string;
  refreshedAt: string;
}

export interface QueuedPrompt {
  queueId: string;
  text: string;
  mode: CopilotMode;
  createdAt: string;
}

export const DEFAULT_COPILOT_MODE: CopilotMode = "ask";

export interface SessionSettings {
  model: CopilotModelId;
  reasoningEffort: ReasoningEffort;
  longContext: boolean;
  permissionMode: PermissionMode;
}

export interface SessionSettingsOptions {
  defaults: SessionSettings;
  models: SessionModelOption[];
  reasoningEfforts: Array<{ id: ReasoningEffort; label: string }>;
  permissionModes: Array<{ id: PermissionMode; label: string }>;
  context: { longContextLabel: string; defaultContextLabel: string };
}

export interface SessionModelOption {
  id: CopilotModelId;
  label: string;
  runtimes: AgentRuntime[];
  supportedReasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
  premiumMultiplier?: number;
}

export interface ModelCatalogSnapshot {
  models: SessionModelOption[];
  source: "github-copilot" | "provider" | "local" | "fallback";
  refreshedAt: string;
  stale: boolean;
  detail?: string;
}

export interface AgentRuntimeOption {
  id: AgentRuntime;
  label: string;
  description: string;
  kind: AgentRuntimeKind;
  supportsTools: boolean;
}

export interface CopilotRuntimeStatus {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  channel: "stable";
  checkedAt: string;
}

export interface ClaudeRuntimeStatus {
  installed: boolean;
  authenticated: boolean;
  currentVersion?: string;
  authMethod?: string;
  subscriptionType?: string;
  accountLabel?: string;
  availableModels?: number;
  checkedAt: string;
}

export interface RuntimeAdapterStatus {
  id: AgentRuntime;
  installed: boolean;
  authenticated: boolean;
  available: boolean;
  currentVersion?: string;
  authMethod?: string;
  accountLabel?: string;
  endpointLabel?: string;
  availableModels?: number;
  models?: SessionModelOption[];
  detail?: string;
  checkedAt: string;
}

export interface ProjectMemoryEntry {
  memoryId: string;
  projectRoot: string;
  text: string;
  createdAt: string;
  updatedAt: string;
}

export const AGENT_RUNTIME_OPTIONS: AgentRuntimeOption[] = [
  {
    id: "copilot",
    label: "Copilot CLI (ACP)",
    description: "Official GitHub Copilot CLI harness over ACP stdio.",
    kind: "cli",
    supportsTools: true,
  },
  {
    id: "claude",
    label: "Claude Code",
    description: "Official Anthropic Claude Code harness via Claude login or ANTHROPIC_API_KEY.",
    kind: "cli",
    supportsTools: true,
  },
  {
    id: "codex",
    label: "Codex CLI",
    description: "Official OpenAI Codex CLI harness via Codex login or OPENAI_API_KEY.",
    kind: "cli",
    supportsTools: true,
  },
  {
    id: "byok-openai",
    label: "OpenAI-Compatible (BYOK)",
    description: "Official OpenAI or compatible HTTPS API using your own API key.",
    kind: "byok",
    supportsTools: false,
  },
  {
    id: "byok-anthropic",
    label: "Anthropic-Compatible (BYOK)",
    description: "Official Anthropic or compatible HTTPS API using your own API key.",
    kind: "byok",
    supportsTools: false,
  },
  {
    id: "ollama",
    label: "Ollama (Local)",
    description: "Local Ollama server protected by strict loopback-only SSRF guard.",
    kind: "local",
    supportsTools: false,
  },
  {
    id: "mlx",
    label: "Apple Silicon MLX (Local)",
    description: "Local mlx_lm.server OpenAI-compatible server protected by loopback-only SSRF guard.",
    kind: "local",
    supportsTools: false,
  },
];

const AGENT_RUNTIME_SET = new Set<AgentRuntime>(AGENT_RUNTIME_OPTIONS.map((option) => option.id));
const CLAUDE_RUNTIMES: AgentRuntime[] = ["copilot", "claude", "byok-anthropic"];
const OPENAI_RUNTIMES: AgentRuntime[] = ["copilot", "codex", "byok-openai"];
const COPILOT_ONLY: AgentRuntime[] = ["copilot"];

export const COPILOT_MODEL_OPTIONS: SessionSettingsOptions["models"] = [
  { id: "auto", label: "Auto", runtimes: COPILOT_ONLY },
  { id: "claude-sonnet-4.5", label: "Claude Sonnet 4.5", runtimes: CLAUDE_RUNTIMES },
  { id: "claude-opus-4.5", label: "Claude Opus 4.5", runtimes: CLAUDE_RUNTIMES },
  { id: "claude-haiku-4.5", label: "Claude Haiku 4.5", runtimes: CLAUDE_RUNTIMES },
  { id: "gpt-5-codex", label: "GPT-5 Codex", runtimes: OPENAI_RUNTIMES },
  { id: "gpt-5", label: "GPT-5", runtimes: OPENAI_RUNTIMES },
  { id: "gpt-5-mini", label: "GPT-5 Mini", runtimes: OPENAI_RUNTIMES },
  { id: "gpt-4.1", label: "GPT-4.1", runtimes: OPENAI_RUNTIMES },
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", runtimes: COPILOT_ONLY },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", runtimes: COPILOT_ONLY },
];

export const CODEX_DEFAULT_MODELS: SessionModelOption[] = [
  { id: "auto", label: "Auto (Codex default)", runtimes: ["codex"] },
  { id: "gpt-5-codex", label: "GPT-5 Codex", runtimes: OPENAI_RUNTIMES },
  { id: "gpt-5", label: "GPT-5", runtimes: OPENAI_RUNTIMES },
  { id: "gpt-5-mini", label: "GPT-5 Mini", runtimes: OPENAI_RUNTIMES },
  { id: "o3", label: "o3", runtimes: OPENAI_RUNTIMES },
  { id: "o4-mini", label: "o4-mini", runtimes: OPENAI_RUNTIMES },
];

export const BYOK_OPENAI_DEFAULT_MODELS: SessionModelOption[] = [
  { id: "gpt-5", label: "GPT-5", runtimes: OPENAI_RUNTIMES },
  { id: "gpt-5-mini", label: "GPT-5 Mini", runtimes: OPENAI_RUNTIMES },
  { id: "gpt-4.1", label: "GPT-4.1", runtimes: OPENAI_RUNTIMES },
  { id: "gpt-4o", label: "GPT-4o", runtimes: OPENAI_RUNTIMES },
  { id: "o3", label: "o3", runtimes: OPENAI_RUNTIMES },
  { id: "o4-mini", label: "o4-mini", runtimes: OPENAI_RUNTIMES },
];

export const BYOK_ANTHROPIC_DEFAULT_MODELS: SessionModelOption[] = [
  { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", runtimes: CLAUDE_RUNTIMES },
  { id: "claude-opus-4-5", label: "Claude Opus 4.5", runtimes: CLAUDE_RUNTIMES },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", runtimes: CLAUDE_RUNTIMES },
];

export const OLLAMA_DEFAULT_MODELS: SessionModelOption[] = [
  { id: "qwen2.5-coder:32b", label: "Qwen 2.5 Coder 32B", runtimes: ["ollama"] },
  { id: "qwen2.5-coder:14b", label: "Qwen 2.5 Coder 14B", runtimes: ["ollama"] },
  { id: "llama3.3:70b", label: "Llama 3.3 70B", runtimes: ["ollama"] },
  { id: "deepseek-r1:14b", label: "DeepSeek R1 14B", runtimes: ["ollama"] },
];

export const MLX_DEFAULT_MODELS: SessionModelOption[] = [
  { id: "mlx-community/Qwen2.5-Coder-32B-Instruct-4bit", label: "Qwen 2.5 Coder 32B (MLX 4-bit)", runtimes: ["mlx"] },
  { id: "mlx-community/Qwen2.5-Coder-14B-Instruct-4bit", label: "Qwen 2.5 Coder 14B (MLX 4-bit)", runtimes: ["mlx"] },
  { id: "mlx-community/Llama-3.3-70B-Instruct-4bit", label: "Llama 3.3 70B (MLX 4-bit)", runtimes: ["mlx"] },
  { id: "mlx-community/DeepSeek-R1-Distill-Qwen-14B-4bit", label: "DeepSeek R1 Qwen 14B (MLX 4-bit)", runtimes: ["mlx"] },
];

export const REASONING_EFFORT_OPTIONS: SessionSettingsOptions["reasoningEfforts"] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "XHigh" },
  { id: "max", label: "Max" },
];

export const DEFAULT_SESSION_SETTINGS: SessionSettings = {
  model: "claude-sonnet-4.5",
  reasoningEffort: "max",
  longContext: true,
  permissionMode: "ask",
};

export const SESSION_SETTINGS_OPTIONS: SessionSettingsOptions = {
  defaults: DEFAULT_SESSION_SETTINGS,
  models: COPILOT_MODEL_OPTIONS,
  reasoningEfforts: REASONING_EFFORT_OPTIONS,
  permissionModes: [
    { id: "ask", label: "Ask approval" },
    { id: "yolo", label: "YOLO" },
  ],
  context: {
    defaultContextLabel: "Default context",
    longContextLabel: "Long context",
  },
};

export interface DeskEvent<TType extends string = string, TPayload = unknown> {
  seq: number;
  sessionId: string;
  emittedAt: string;
  type: TType;
  payload: TPayload;
}

export type DeskSessionStatusEvent = DeskEvent<
  "session.status",
  {
    status: DeskSessionStatus;
    reason?: string;
  }
>;

export type DeskAgentTextDeltaEvent = DeskEvent<
  "timeline.agent_text_delta",
  {
    text: string;
    messageId?: string;
  }
>;

export type DeskAgentTextDoneEvent = DeskEvent<
  "timeline.agent_text_done",
  {
    stopReason?: string;
  }
>;

export type DeskUserMessageEvent = DeskEvent<
  "timeline.user_message",
  {
    text: string;
    turnId?: string;
    mode?: CopilotMode;
  }
>;

export type DeskToolStartedEvent = DeskEvent<
  "tool.started",
  {
    toolCallId: string;
    title: string;
    kind: string;
    status: string;
    path?: string;
  }
>;

export type DeskToolCompletedEvent = DeskEvent<
  "tool.completed",
  {
    toolCallId: string;
    status: string;
    title?: string;
  }
>;

export type DeskPlanEvent = DeskEvent<
  "plan.updated",
  {
    entries: Array<{ title: string; status?: string }>;
  }
>;

export type DeskFilesChangedEvent = DeskEvent<
  "files.changed",
  {
    files: Array<{ path: string; status: "added" | "modified" | "deleted" }>;
  }
>;

export type DeskOutputEvent = DeskEvent<
  "tool.output_delta",
  {
    toolCallId?: string;
    text: string;
  }
>;

export type DeskApprovalRequestedEvent = DeskEvent<
  "approval.requested",
  {
    approvalId: string;
    title: string;
    command?: string;
    cwd?: string;
    risk?: string;
    riskLevel?: ApprovalRiskLevel;
    riskCategory?: ApprovalRiskCategory;
    riskLabel?: string;
    isGitPush?: boolean;
    options?: Array<{ optionId: string; name: string; kind: string }>;
  }
>;

export type DeskApprovalResolvedEvent = DeskEvent<
  "approval.resolved",
  {
    approvalId: string;
    status: Exclude<ApprovalStatus, "pending">;
  }
>;

export type DeskPromptQueuedEvent = DeskEvent<"queue.prompt_added", QueuedPrompt>;

export type DeskPromptQueueChangedEvent = DeskEvent<
  "queue.prompt_changed",
  {
    queueId: string;
    action: "started" | "prioritized" | "removed" | "steering";
  }
>;

export type KnownDeskEvent =
  | DeskSessionStatusEvent
  | DeskUserMessageEvent
  | DeskAgentTextDeltaEvent
  | DeskAgentTextDoneEvent
  | DeskToolStartedEvent
  | DeskToolCompletedEvent
  | DeskPlanEvent
  | DeskFilesChangedEvent
  | DeskOutputEvent
  | DeskApprovalRequestedEvent
  | DeskApprovalResolvedEvent
  | DeskPromptQueuedEvent
  | DeskPromptQueueChangedEvent;

export function createEventSequencer(sessionId: string, now = () => new Date(), startSeq = 0): {
  next<TType extends string, TPayload>(
    type: TType,
    payload: TPayload,
  ): DeskEvent<TType, TPayload>;
} {
  let seq = startSeq;

  return {
    next(type, payload) {
      seq += 1;
      return {
        seq,
        sessionId,
        emittedAt: now().toISOString(),
        type,
        payload,
      };
    },
  };
}

export function redactForClient(value: string): string {
  return value
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]+)\b/g, "[redacted-token]")
    .replace(/\bsk-ant-[A-Za-z0-9_-]{12,}/g, "[redacted-token]")
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, "[redacted-token]")
    .replace(/\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/g, "[redacted-code]")
    .replace(/((?:secret|cookie|password|api[_-]?key)\s*[=:]\s*)\S+/gi, "$1[redacted]")
    .replace(/(Authorization:\s*Bearer\s+)\S+/gi, "$1[redacted]");
}

export function redactJsonForClient(value: unknown): unknown {
  if (typeof value === "string") {
    return redactForClient(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonForClient(item));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        /token|secret|cookie|password|authorization|api[_-]?key/i.test(key)
          ? "[redacted]"
          : redactJsonForClient(item),
      ]),
    );
  }
  return value;
}

const GIT_GLOBAL_OPT_PATTERN =
  "(?:-[Cc]\\s+(?:\"[^\"]*\"|'[^']*'|\\S+)|--(?:git-dir|work-tree|namespace|super-prefix|config-env)(?:=|\\s+)(?:\"[^\"]*\"|'[^']*'|\\S+)|--?[A-Za-z0-9-]+(?:=(?:\"[^\"]*\"|'[^']*'|\\S+))?)";
const GIT_PUSH_RE = new RegExp(`\\bgit\\b(?:\\s+${GIT_GLOBAL_OPT_PATTERN})*\\s+push\\b`, "i");
const GIT_PUSH_SEGMENT_RE = new RegExp(`\\bgit\\b(?:\\s+${GIT_GLOBAL_OPT_PATTERN})*\\s+push\\b[^;&|\\n]*`, "gi");
const GH_PR_MERGE_RE = /\bgh\s+pr\s+merge\b/i;
const FORCE_PUSH_FLAG_RE = /(?:^|\s)(?:--force(?:-with-lease|-if-includes)?|-[A-Za-z]*f[A-Za-z]*)(?=\s|$)/i;
const DESTRUCTIVE_SHELL_PATTERNS: RegExp[] = [
  /\brm\s+(?:-[A-Za-z]*r[A-Za-z]*f[A-Za-z]*|-[A-Za-z]*f[A-Za-z]*r[A-Za-z]*|(?:-[A-Za-z]*r[A-Za-z]*|--recursive)\s+(?:-[A-Za-z]*f[A-Za-z]*|--force)|(?:-[A-Za-z]*f[A-Za-z]*|--force)\s+(?:-[A-Za-z]*r[A-Za-z]*|--recursive))\b/i,
  new RegExp(`\\bgit\\b(?:\\s+${GIT_GLOBAL_OPT_PATTERN})*\\s+reset\\b[^\\n;|&]*--hard\\b`, "i"),
  new RegExp(`\\bgit\\b(?:\\s+${GIT_GLOBAL_OPT_PATTERN})*\\s+clean\\b[^\\n;|&]*(?:-[A-Za-z]*f[A-Za-z]*d|-[A-Za-z]*d[A-Za-z]*f|-f\\s+-d|-d\\s+-f)`, "i"),
  /\bchmod\b[^\n;|&]*\b0?777\b/i,
  /\b(?:curl|wget)\b[^\n;]*\|\s*(?:sudo\s+)?(?:ba|z|da|a)?sh\b/i,
  /\bdd\s+/i,
  /\bmkfs(?:\.[A-Za-z0-9_-]+)?\b/i,
  /\bsudo\s+/i,
];
const SHELL_TITLE_RE = /\b(?:bash|shell|terminal|exec(?:ute)?|run\s+command)\b/i;
const FILE_WRITE_RE = /\b(?:write|edit|delete|patch|modify)\b/i;

export function classifyApprovalRisk(input: {
  title?: string;
  command?: string;
  risk?: string;
}): ApprovalRiskAssessment {
  const title = (input.title ?? "").trim();
  const command = (input.command ?? "").trim();
  const risk = (input.risk ?? "").trim();
  const combined = [title, command, risk].filter(Boolean).join("\n");

  const hasGitPush = GIT_PUSH_RE.test(combined) || GH_PR_MERGE_RE.test(combined);
  const pushSegments = combined.match(GIT_PUSH_SEGMENT_RE) ?? [];
  const hasForcePush = pushSegments.some((segment) => FORCE_PUSH_FLAG_RE.test(segment));
  const hasDestructiveShell = DESTRUCTIVE_SHELL_PATTERNS.some((pattern) => pattern.test(combined));

  if (hasGitPush) {
    const isDestructive = hasForcePush || hasDestructiveShell;
    return {
      category: "git_push",
      level: "high",
      label: "GIT PUSH",
      summary: hasForcePush
        ? "Force-pushing commits can rewrite remote Git history. Verify branch, remote, and diff before approving."
        : GH_PR_MERGE_RE.test(combined) && !GIT_PUSH_RE.test(combined)
          ? "Merges a pull request on the remote repository. Verify checks and diff before approving."
          : "Pushes local commits to a remote Git repository. Verify branch, remote, and diff before approving.",
      isGitPush: true,
      isDestructive,
    };
  }

  if (hasDestructiveShell) {
    return {
      category: "shell",
      level: "high",
      label: "HIGH-RISK SHELL",
      summary: "Destructive or privileged shell command. Review the exact arguments before approving.",
      isGitPush: false,
      isDestructive: true,
    };
  }

  if (command.length > 0 || SHELL_TITLE_RE.test(title)) {
    return {
      category: "shell",
      level: "medium",
      label: "SHELL",
      summary: "Executes a shell command in the session workspace. Review the command before approving.",
      isGitPush: false,
      isDestructive: false,
    };
  }

  if (FILE_WRITE_RE.test(`${title} ${risk}`)) {
    return {
      category: "file_write",
      level: "medium",
      label: "FILE WRITE",
      summary: "Creates, edits, or deletes workspace files. Review the target path before approving.",
      isGitPush: false,
      isDestructive: false,
    };
  }

  return {
    category: "other",
    level: "low",
    label: "TOOL",
    summary: "Tool action requires explicit operator approval before continuing.",
    isGitPush: false,
    isDestructive: false,
  };
}

export function validateSessionSettings(input: unknown): SessionSettings {
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const model = raw.model ?? DEFAULT_SESSION_SETTINGS.model;
  const reasoningEffort = raw.reasoningEffort ?? DEFAULT_SESSION_SETTINGS.reasoningEffort;
  const longContext = raw.longContext ?? DEFAULT_SESSION_SETTINGS.longContext;
  const permissionMode = raw.permissionMode ?? DEFAULT_SESSION_SETTINGS.permissionMode;
  if (!isCopilotModelId(model)) {
    throw new ClientSafeError(400, "invalid_model", "Selected model is not supported.");
  }
  if (!isReasoningEffort(reasoningEffort)) {
    throw new ClientSafeError(400, "invalid_reasoning_effort", "Selected reasoning effort is not supported.");
  }
  if (typeof longContext !== "boolean") {
    throw new ClientSafeError(400, "invalid_context", "Long context must be true or false.");
  }
  if (!isPermissionMode(permissionMode)) {
    throw new ClientSafeError(400, "invalid_permission_mode", "Selected permission mode is not supported.");
  }
  return { model, reasoningEffort, longContext, permissionMode };
}

export function validateCopilotMode(input: unknown): CopilotMode {
  const mode = input ?? DEFAULT_COPILOT_MODE;
  if (mode === "ask" || mode === "plan" || mode === "goal") return mode;
  throw new ClientSafeError(400, "invalid_copilot_mode", "Selected Copilot mode is not supported.");
}

export function validateAgentRuntime(input: unknown): AgentRuntime {
  const runtime = input ?? "copilot";
  if (typeof runtime === "string" && AGENT_RUNTIME_SET.has(runtime as AgentRuntime)) {
    return runtime as AgentRuntime;
  }
  throw new ClientSafeError(
    400,
    "invalid_agent_runtime",
    `Agent runtime must be one of: ${AGENT_RUNTIME_OPTIONS.map((option) => option.id).join(", ")}.`,
  );
}

export function modelSupportsRuntime(model: CopilotModelId, runtime: AgentRuntime): boolean {
  if (!isCopilotModelId(model)) return false;
  switch (runtime) {
    case "copilot":
      return !isLocalTaggedModelId(model);
    case "claude":
      return model === "auto" || isClaudeModelId(model);
    case "codex":
      return model === "auto" || isCodexModelId(model);
    case "byok-openai":
    case "byok-anthropic":
    case "ollama":
    case "mlx":
      return true;
    default:
      return false;
  }
}

export function settingsForRuntime(settings: SessionSettings, runtime: AgentRuntime): SessionSettings {
  const safe = validateSessionSettings(settings);
  const safeRuntime = validateAgentRuntime(runtime);
  if (modelSupportsRuntime(safe.model, safeRuntime)) return safe;
  const runtimeLabel = AGENT_RUNTIME_OPTIONS.find((option) => option.id === safeRuntime)?.label ?? safeRuntime;
  throw new ClientSafeError(
    400,
    "model_runtime_mismatch",
    `${runtimeLabel} cannot use model ${safe.model}. Choose a compatible runtime or model.`,
  );
}

export function runtimesForModel(model: CopilotModelId): AgentRuntime[] {
  if (!isCopilotModelId(model)) return [];
  if (model === "auto") return ["copilot"];
  if (isMlxModelId(model)) return ["mlx"];
  if (isOllamaModelId(model)) return ["ollama"];
  if (/^hf\.co\//i.test(model)) return ["ollama", "mlx"];
  if (isClaudeModelId(model)) return ["copilot", "claude", "byok-anthropic"];
  if (isCodexModelId(model)) return ["copilot", "codex", "byok-openai"];
  return ["copilot"];
}

export function validateWorkspaceStrategy(input: unknown): WorkspaceStrategy {
  const strategy = input ?? "auto";
  if (strategy === "auto" || strategy === "direct" || strategy === "worktree") return strategy;
  throw new ClientSafeError(400, "invalid_workspace_strategy", "Workspace strategy must be auto, direct, or worktree.");
}

export function sessionSettingsToCopilotArgs(settings: SessionSettings): string[] {
  const safe = validateSessionSettings(settings);
  return [
    "--model",
    safe.model,
    "--reasoning-effort",
    safe.reasoningEffort,
    "--context",
    safe.longContext ? "long_context" : "default",
    "--enable-memory",
    ...(safe.permissionMode === "yolo" ? ["--allow-all"] : []),
  ];
}

export class ClientSafeError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function assertAllowedProjectRoot(candidate: string, allowedRoots: string[]): string {
  if (!path.isAbsolute(candidate)) {
    throw new ClientSafeError(400, "project_root_not_absolute", "Project root must be absolute.");
  }

  const resolvedCandidate = path.resolve(candidate);
  const normalizedRoots = allowedRoots.map((root) => path.resolve(root));
  const allowed = normalizedRoots.some(
    (root) => resolvedCandidate === root || resolvedCandidate.startsWith(`${root}${path.sep}`),
  );

  if (!allowed) {
    throw new ClientSafeError(403, "project_root_not_allowed", "Project root is not allowed.");
  }

  return resolvedCandidate;
}

export function isCopilotModelId(value: unknown): value is CopilotModelId {
  return typeof value === "string"
    && !value.includes("..")
    && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value);
}

function isClaudeModelId(value: string): boolean {
  return !value.includes(":") && /^(?:anthropic\/)?claude(?:[-.]|$)/i.test(value);
}

function isCodexModelId(value: string): boolean {
  return !value.includes(":") && /^(?:openai\/)?(?:gpt-|codex(?:[-.]|$)|o[134](?:[-.]|$))/i.test(value);
}

function isMlxModelId(value: string): boolean {
  return /^(?:mlx-community|mlx)\//i.test(value);
}

function isOllamaModelId(value: string): boolean {
  return value.includes(":") || /^ollama\//i.test(value);
}

function isLocalTaggedModelId(value: string): boolean {
  return isMlxModelId(value) || isOllamaModelId(value) || /^hf\.co\//i.test(value);
}

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && REASONING_EFFORT_OPTIONS.some((option) => option.id === value);
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "ask" || value === "yolo";
}
