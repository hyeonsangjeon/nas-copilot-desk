import path from "node:path";
import { ClientSafeError, isCopilotModelId } from "@nas-copilot-desk/core";
import { DEFAULT_MLX_BASE_URL, DEFAULT_OLLAMA_BASE_URL } from "./local-llm-runtime.js";
import { validateExternalByokUrlSync, validateLocalLlmUrlSync } from "./ssrf-guard.js";

const DEFAULT_PROMPT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const DEFAULT_COPILOT_RESUME_TIMEOUT_MS = 60_000;
const DEFAULT_PREVIEW_PORTS = [3000, 4173, 5173, 8000, 8080, 8888];
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";

export interface ByokProviderConfig {
  baseUrl: string;
  apiKey: string;
  models: string[];
}

export interface LocalLlmProviderConfig {
  enabled: boolean;
  baseUrl: string;
  models: string[];
  allowPrivateHosts: boolean;
}

export interface DeskServerConfig {
  host: string;
  port: number;
  unixSocket?: string;
  databaseFile?: string;
  stateFile?: string;
  worktreeRoot?: string;
  previewOrigin?: string;
  previewPorts?: number[];
  push?: {
    subject: string;
    publicKey: string;
    privateKey: string;
  };
  mode: "mock" | "live";
  auth: AuthConfig;
  projectRoots: string[];
  promptTimeoutMs: number;
  cleanupDelayMs: number;
  maxConcurrentSessions?: number;
  copilotResumeTimeoutMs?: number;
  alwaysApproveGitPush?: boolean;
  copilotExecutable: string;
  claudeExecutable?: string;
  codexExecutable?: string;
  claudeApiKey?: string;
  codexApiKey?: string;
  byokOpenAi?: ByokProviderConfig;
  byokAnthropic?: ByokProviderConfig;
  ollama?: LocalLlmProviderConfig;
  mlx?: LocalLlmProviderConfig;
}

export type AuthConfig =
  | {
      mode: "local-dev";
      publicOrigin: string;
    }
  | {
      mode: "github-tailscale";
      publicOrigin: string;
      githubClientId: string;
      githubClientSecret: string;
      allowedGitHubUserIds: Set<number>;
      allowedTailscaleLogins: Set<string>;
      sessionSecret: string;
      idleTimeoutMs: number;
      absoluteTimeoutMs: number;
    };

export function loadConfig(env = process.env): DeskServerConfig {
  const host = env.DESK_HOST ?? "127.0.0.1";
  const port = parsePositiveMs(env.PORT ?? env.DESK_PORT ?? "3000", "invalid_port");
  const mode = env.DESK_ACP_MODE === "live" ? "live" : "mock";
  const publicOrigin = (env.DESK_PUBLIC_ORIGIN ?? `http://${host}:${port}`).replace(/\/$/, "");
  const authMode = env.DESK_AUTH_MODE ?? "github-tailscale";
  const unixSocket = parseUnixSocket(env.DESK_UNIX_SOCKET);
  const stateFile = parseStateFile(env.DESK_STATE_FILE, unixSocket);
  const databaseFile = parseDatabaseFile(env.DESK_DATABASE_FILE, unixSocket, stateFile);
  const roots = (env.DESK_PROJECT_ROOTS ?? "")
    .split(path.delimiter)
    .map((root) => root.trim())
    .filter(Boolean);

  if (roots.length === 0 && env.NODE_ENV !== "test") {
    throw new ClientSafeError(
      500,
      "missing_project_roots",
      "Set DESK_PROJECT_ROOTS to one or more absolute project roots.",
    );
  }

  if (!isLoopbackHost(host)) {
    throw new ClientSafeError(
      500,
      "unsafe_bind_rejected",
      "Desk must bind to loopback behind Tailscale Serve.",
    );
  }

  const auth = loadAuthConfig(authMode, publicOrigin, env);
  const projectRoots = roots.map((root) => path.resolve(root));
  const worktreeRoot = parseWorktreeRoot(env.DESK_WORKTREE_ROOT, env.DESK_AUTO_WORKTREES, projectRoots);
  const previewOrigin = parsePreviewOrigin(env.DESK_PREVIEW_ORIGIN, publicOrigin, authMode);
  const push = parsePushConfig(env);
  const alwaysApproveGitPush = parseBooleanFlag(
    env.DESK_ALWAYS_APPROVE_GIT_PUSH,
    true,
    "invalid_always_approve_git_push",
  );
  const allowPrivateLocalHosts = parseBooleanFlag(
    env.DESK_LOCAL_LLM_ALLOW_PRIVATE_HOSTS,
    false,
    "invalid_local_llm_allow_private_hosts",
  );
  const byokOpenAi = parseByokConfig(
    env.DESK_OPENAI_API_KEY,
    env.DESK_OPENAI_BASE_URL,
    DEFAULT_OPENAI_BASE_URL,
    env.DESK_OPENAI_MODELS,
  );
  const byokAnthropic = parseByokConfig(
    env.DESK_ANTHROPIC_API_KEY,
    env.DESK_ANTHROPIC_BASE_URL,
    DEFAULT_ANTHROPIC_BASE_URL,
    env.DESK_ANTHROPIC_MODELS,
  );
  const ollama = parseLocalLlmConfig(
    env.DESK_OLLAMA_ENABLED,
    env.DESK_OLLAMA_BASE_URL,
    DEFAULT_OLLAMA_BASE_URL,
    env.DESK_OLLAMA_MODELS,
    allowPrivateLocalHosts,
    "invalid_ollama_enabled",
  );
  const mlx = parseLocalLlmConfig(
    env.DESK_MLX_ENABLED,
    env.DESK_MLX_BASE_URL,
    DEFAULT_MLX_BASE_URL,
    env.DESK_MLX_MODELS,
    allowPrivateLocalHosts,
    "invalid_mlx_enabled",
  );

  return {
    host,
    port,
    unixSocket,
    databaseFile,
    stateFile,
    worktreeRoot,
    previewOrigin,
    previewPorts: parsePreviewPorts(env.DESK_PREVIEW_PORTS),
    push,
    mode,
    auth,
    projectRoots,
    promptTimeoutMs: parsePositiveMs(env.DESK_PROMPT_TIMEOUT_MS ?? String(DEFAULT_PROMPT_TIMEOUT_MS), "invalid_prompt_timeout_ms"),
    cleanupDelayMs: parseNonNegativeMs(env.DESK_CLEANUP_DELAY_MS ?? String(2_000), "invalid_cleanup_delay_ms"),
    maxConcurrentSessions: parsePositiveInteger(
      env.DESK_MAX_CONCURRENT_SESSIONS ?? "3",
      "invalid_max_concurrent_sessions",
    ),
    copilotResumeTimeoutMs: parsePositiveMs(
      env.DESK_COPILOT_RESUME_TIMEOUT_MS ?? String(DEFAULT_COPILOT_RESUME_TIMEOUT_MS),
      "invalid_copilot_resume_timeout_ms",
    ),
    alwaysApproveGitPush,
    copilotExecutable: env.COPILOT_CLI_PATH ?? "copilot",
    claudeExecutable: env.CLAUDE_CLI_PATH ?? "claude",
    codexExecutable: env.CODEX_CLI_PATH?.trim() || "codex",
    claudeApiKey: env.ANTHROPIC_API_KEY?.trim() || undefined,
    codexApiKey: env.OPENAI_API_KEY?.trim() || undefined,
    byokOpenAi,
    byokAnthropic,
    ollama,
    mlx,
  };
}

function parseBooleanFlag(value: string | undefined, defaultValue: boolean, code: string): boolean {
  if (value === undefined || value.trim() === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw new ClientSafeError(500, code, `Configuration flag ${code} must be 0, 1, true, or false.`);
}

function parseModelList(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  const models = [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))];
  if (models.some((model) => !isCopilotModelId(model))) {
    throw new ClientSafeError(500, "invalid_adapter_models", "Configured model list contains an invalid model identifier.");
  }
  return models;
}

function parseByokConfig(
  apiKeyRaw: string | undefined,
  baseUrlRaw: string | undefined,
  defaultBaseUrl: string,
  modelsRaw: string | undefined,
): ByokProviderConfig | undefined {
  const apiKey = apiKeyRaw?.trim();
  const explicitBaseUrl = baseUrlRaw?.trim();
  if (!apiKey) {
    if (explicitBaseUrl) validateExternalByokUrlSync(explicitBaseUrl);
    return undefined;
  }
  const candidate = explicitBaseUrl || defaultBaseUrl;
  const validated = validateExternalByokUrlSync(candidate);
  const baseUrl = validated.toString().replace(/\/+$/, "");
  return {
    baseUrl,
    apiKey,
    models: parseModelList(modelsRaw),
  };
}

function parseLocalLlmConfig(
  enabledRaw: string | undefined,
  baseUrlRaw: string | undefined,
  defaultBaseUrl: string,
  modelsRaw: string | undefined,
  allowPrivateHosts: boolean,
  enabledErrorCode: string,
): LocalLlmProviderConfig | undefined {
  const explicitEnabled = parseBooleanFlag(enabledRaw, false, enabledErrorCode);
  const explicitBaseUrl = baseUrlRaw?.trim();
  const enabled = explicitEnabled || Boolean(explicitBaseUrl);
  if (!enabled) return undefined;
  const candidate = explicitBaseUrl || defaultBaseUrl;
  const validated = validateLocalLlmUrlSync(candidate, { allowPrivateHosts });
  const baseUrl = validated.toString().replace(/\/+$/, "");
  return {
    enabled: true,
    baseUrl,
    models: parseModelList(modelsRaw),
    allowPrivateHosts,
  };
}

function parsePushConfig(env: NodeJS.ProcessEnv): DeskServerConfig["push"] {
  const values = [env.DESK_VAPID_SUBJECT, env.DESK_VAPID_PUBLIC_KEY, env.DESK_VAPID_PRIVATE_KEY];
  if (values.every((value) => !value?.trim())) return undefined;
  if (values.some((value) => !value?.trim())) {
    throw new ClientSafeError(500, "incomplete_vapid_config", "Set DESK_VAPID_SUBJECT, DESK_VAPID_PUBLIC_KEY, and DESK_VAPID_PRIVATE_KEY together.");
  }
  const subject = env.DESK_VAPID_SUBJECT!.trim();
  if (!subject.startsWith("mailto:") && !subject.startsWith("https://")) {
    throw new ClientSafeError(500, "invalid_vapid_subject", "DESK_VAPID_SUBJECT must be a mailto: or HTTPS URL.");
  }
  const publicKey = env.DESK_VAPID_PUBLIC_KEY!.trim();
  const privateKey = env.DESK_VAPID_PRIVATE_KEY!.trim();
  if (publicKey.length < 40 || privateKey.length < 20) {
    throw new ClientSafeError(500, "invalid_vapid_key", "VAPID keys are invalid.");
  }
  return { subject, publicKey, privateKey };
}

function parsePreviewOrigin(value: string | undefined, publicOrigin: string, authMode: string): string | undefined {
  if (!value?.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ClientSafeError(500, "invalid_preview_origin", "DESK_PREVIEW_ORIGIN must be a valid absolute origin.");
  }
  if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new ClientSafeError(500, "invalid_preview_origin", "DESK_PREVIEW_ORIGIN must contain only scheme, host, and optional port.");
  }
  if (parsed.origin === new URL(publicOrigin).origin) {
    throw new ClientSafeError(500, "preview_origin_not_isolated", "DESK_PREVIEW_ORIGIN must differ from DESK_PUBLIC_ORIGIN.");
  }
  if (authMode === "local-dev") {
    if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname)) {
      throw new ClientSafeError(500, "invalid_preview_origin", "Local preview origin must use HTTP loopback on a separate port.");
    }
  } else if (parsed.protocol !== "https:") {
    throw new ClientSafeError(500, "invalid_preview_origin", "Production preview origin must use HTTPS.");
  }
  return parsed.origin;
}

function parsePreviewPorts(value: string | undefined): number[] {
  const raw = value?.trim() ? value.split(",") : DEFAULT_PREVIEW_PORTS.map(String);
  const ports = [...new Set(raw.map((item) => Number(item.trim())))];
  if (ports.length === 0 || ports.length > 20 || ports.some((port) => !Number.isSafeInteger(port) || port < 1 || port > 65_535)) {
    throw new ClientSafeError(500, "invalid_preview_ports", "DESK_PREVIEW_PORTS must contain 1 to 20 comma-separated TCP ports.");
  }
  return ports;
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function loadAuthConfig(mode: string, publicOrigin: string, env: NodeJS.ProcessEnv): AuthConfig {
  if (mode === "local-dev") {
    if (env.DESK_LOCAL_DEV_AUTH_BYPASS !== "1") {
      throw new ClientSafeError(
        500,
        "local_dev_auth_flag_required",
        "DESK_AUTH_MODE=local-dev requires DESK_LOCAL_DEV_AUTH_BYPASS=1.",
      );
    }
    if (!isLocalOrigin(publicOrigin)) {
      throw new ClientSafeError(
        500,
        "local_dev_origin_rejected",
        "Local development auth bypass requires a loopback public origin.",
      );
    }
    return { mode: "local-dev", publicOrigin };
  }

  if (mode !== "github-tailscale") {
    throw new ClientSafeError(500, "invalid_auth_mode", "DESK_AUTH_MODE must be github-tailscale or local-dev.");
  }
  if (!publicOrigin.startsWith("https://")) {
    throw new ClientSafeError(500, "https_origin_required", "Production auth requires an HTTPS public origin.");
  }
  const githubClientId = required(env.DESK_GITHUB_CLIENT_ID, "missing_github_client_id");
  const githubClientSecret = required(env.DESK_GITHUB_CLIENT_SECRET, "missing_github_client_secret");
  const sessionSecret = required(env.DESK_SESSION_SECRET, "missing_session_secret");
  if (sessionSecret.length < 32) {
    throw new ClientSafeError(500, "weak_session_secret", "DESK_SESSION_SECRET must be at least 32 characters.");
  }
  const allowedGitHubUserIds = parseNumericSet(env.DESK_ALLOWED_GITHUB_USER_IDS, "missing_allowed_github_ids");
  const allowedTailscaleLogins = parseStringSet(env.DESK_ALLOWED_TAILSCALE_LOGINS, "missing_allowed_tailscale_logins");

  return {
    mode: "github-tailscale",
    publicOrigin,
    githubClientId,
    githubClientSecret,
    allowedGitHubUserIds,
    allowedTailscaleLogins,
    sessionSecret,
    idleTimeoutMs: parsePositiveMs(env.DESK_SESSION_IDLE_MS ?? String(30 * 60 * 1000), "invalid_session_idle_ms"),
    absoluteTimeoutMs: parsePositiveMs(env.DESK_SESSION_ABSOLUTE_MS ?? String(12 * 60 * 60 * 1000), "invalid_session_absolute_ms"),
  };
}

function required(value: string | undefined, code: string): string {
  if (!value) throw new ClientSafeError(500, code, `Missing required configuration: ${code}.`);
  return value;
}

function parseNumericSet(value: string | undefined, code: string): Set<number> {
  if (!value) throw new ClientSafeError(500, code, `Missing required configuration: ${code}.`);
  const parts = value.split(",").map((item) => item.trim()).filter(Boolean);
  if (parts.length === 0) throw new ClientSafeError(500, code, `Missing required configuration: ${code}.`);
  const ids = parts.map((item) => Number(item));
  if (!ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new ClientSafeError(500, "invalid_numeric_allowlist", "Allowed GitHub user IDs must be positive integers.");
  }
  return new Set(ids);
}

function parseStringSet(value: string | undefined, code: string): Set<string> {
  const items = value?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
  if (items.length === 0) throw new ClientSafeError(500, code, `Missing required configuration: ${code}.`);
  return new Set(items);
}

function isLocalOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

function parsePositiveMs(value: string, code: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ClientSafeError(500, code, "Timeout configuration must be a positive number of milliseconds.");
  }
  return parsed;
}

function parseNonNegativeMs(value: string, code: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ClientSafeError(500, code, "Timeout configuration must be a non-negative number of milliseconds.");
  }
  return parsed;
}

function parsePositiveInteger(value: string, code: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ClientSafeError(500, code, "Concurrent session limit must be a positive integer.");
  }
  return parsed;
}

function parseUnixSocket(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  if (!path.isAbsolute(value)) {
    throw new ClientSafeError(500, "invalid_unix_socket", "DESK_UNIX_SOCKET must be an absolute filesystem path.");
  }
  return path.resolve(value);
}

function parseStateFile(value: string | undefined, unixSocket: string | undefined): string | undefined {
  if (value?.trim()) {
    if (!path.isAbsolute(value)) {
      throw new ClientSafeError(500, "invalid_state_file", "DESK_STATE_FILE must be an absolute filesystem path.");
    }
    return path.resolve(value);
  }
  if (!unixSocket) return undefined;
  return path.join(path.dirname(unixSocket), "nas-copilot-desk-state.json");
}

function parseDatabaseFile(
  value: string | undefined,
  unixSocket: string | undefined,
  legacyStateFile: string | undefined,
): string | undefined {
  if (value?.trim()) {
    if (!path.isAbsolute(value)) {
      throw new ClientSafeError(500, "invalid_database_file", "DESK_DATABASE_FILE must be an absolute filesystem path.");
    }
    return path.resolve(value);
  }
  if (unixSocket) return path.join(path.dirname(unixSocket), "nas-copilot-desk.sqlite3");
  if (!legacyStateFile) return undefined;
  return legacyStateFile.endsWith(".json")
    ? `${legacyStateFile.slice(0, -".json".length)}.sqlite3`
    : `${legacyStateFile}.sqlite3`;
}

function parseWorktreeRoot(
  value: string | undefined,
  enabledValue: string | undefined,
  projectRoots: string[],
): string | undefined {
  if (enabledValue !== undefined && enabledValue !== "0" && enabledValue !== "1") {
    throw new ClientSafeError(500, "invalid_auto_worktrees", "DESK_AUTO_WORKTREES must be 0 or 1.");
  }
  if (enabledValue === "0" || projectRoots.length === 0) return undefined;
  if (value?.trim()) {
    if (!path.isAbsolute(value)) {
      throw new ClientSafeError(500, "invalid_worktree_root", "DESK_WORKTREE_ROOT must be an absolute filesystem path.");
    }
    return path.resolve(value);
  }
  return path.join(path.dirname(projectRoots[0]), ".desk-worktrees");
}
