import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { URL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  AGENT_RUNTIME_OPTIONS,
  BYOK_ANTHROPIC_DEFAULT_MODELS,
  BYOK_OPENAI_DEFAULT_MODELS,
  CODEX_DEFAULT_MODELS,
  ClientSafeError,
  MLX_DEFAULT_MODELS,
  OLLAMA_DEFAULT_MODELS,
  SESSION_SETTINGS_OPTIONS,
  redactForClient,
  validateAgentRuntime,
  validateCopilotMode,
  type AgentRuntime,
  type AgentRuntimeKind,
  type ClaudeRuntimeStatus,
  type ModelCatalogSnapshot,
  type RuntimeAdapterStatus,
  type SessionModelOption,
} from "@nas-copilot-desk/core";
import { createCopilotAcpRunner, createMockAcpRunner, type AcpRunner } from "@nas-copilot-desk/acp-adapter";
import type { DeskServerConfig } from "./config.js";
import type { Logger } from "./logger.js";
import { AuthService, createFakeProvider, createGitHubOAuthProvider, csrfFromCookie, type GitHubOAuthProvider } from "./auth.js";
import { SessionSupervisor } from "./supervisor.js";
import { createSessionStore } from "./session-store.js";
import { createCopilotPluginManager, type CopilotPluginManager } from "./plugins.js";
import {
  createCopilotRuntimeManager,
  type CopilotRuntimeManager,
} from "./copilot-runtime.js";
import {
  createClaudeAgentRunner,
  createClaudeRuntimeManager,
  type ClaudeRuntimeManager,
} from "./claude-runtime.js";
import {
  createCodexAgentRunner,
  createCodexRuntimeManager,
} from "./codex-runtime.js";
import {
  createByokAnthropicRunner,
  createByokOpenAiRunner,
  createByokRuntimeManager,
} from "./byok-runtime.js";
import {
  createMlxRunner,
  createMlxRuntimeManager,
  createOllamaRunner,
  createOllamaRuntimeManager,
} from "./local-llm-runtime.js";
import {
  createCopilotModelCatalog,
  type CopilotModelCatalog,
} from "./copilot-model-catalog.js";
import {
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_REQUEST_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  saveWorkspaceUploads,
  type WorkspaceUploadInput,
} from "./uploads.js";
import { listWorkspaceDirectories, listWorkspaceProjects } from "./workspace.js";
import {
  createWorkspaceProjectProvisioner,
  type WorkspaceProjectProvisioner,
} from "./workspace-provision.js";
import { createWorkspaceReviewManager, type WorkspaceReviewManager } from "./workspace-review.js";
import {
  createWorkspaceCheckpointManager,
  type WorkspaceCheckpointManager,
} from "./workspace-checkpoints.js";
import { GitWorkspaceManager, type WorkspaceManager } from "./worktrees.js";
import { RuntimeCenter } from "./runtime-center.js";
import { PushService } from "./push.js";
import { DeliveryManager } from "./delivery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface RuntimeAdapterManager {
  status(refresh?: boolean): Promise<RuntimeAdapterStatus>;
}

export interface AgentRuntimeAvailability {
  id: AgentRuntime;
  label: string;
  description: string;
  kind: AgentRuntimeKind;
  supportsTools: boolean;
  available: boolean;
  authenticated: boolean;
  version?: string;
  detail?: string;
  endpointLabel?: string;
  models?: SessionModelOption[];
}

interface DeskRuntimeManagers {
  claude: ClaudeRuntimeManager;
  codex: RuntimeAdapterManager;
  "byok-openai": RuntimeAdapterManager;
  "byok-anthropic": RuntimeAdapterManager;
  ollama: RuntimeAdapterManager;
  mlx: RuntimeAdapterManager;
}

function createMockClaudeRuntimeManager(): ClaudeRuntimeManager {
  return {
    async status() {
      return {
        installed: true,
        authenticated: true,
        currentVersion: "mock",
        authMethod: "claude-login",
        accountLabel: "Claude Code",
        availableModels: BYOK_ANTHROPIC_DEFAULT_MODELS.length,
        checkedAt: new Date().toISOString(),
      };
    },
  };
}

function createMockAdapterManager(
  id: Exclude<AgentRuntime, "copilot" | "claude">,
): RuntimeAdapterManager {
  const templates: Record<
    Exclude<AgentRuntime, "copilot" | "claude">,
    Omit<RuntimeAdapterStatus, "checkedAt">
  > = {
    codex: {
      id: "codex",
      installed: true,
      authenticated: true,
      available: true,
      currentVersion: "mock",
      authMethod: "codex-login",
      accountLabel: "Codex CLI",
      availableModels: CODEX_DEFAULT_MODELS.length,
      models: structuredClone(CODEX_DEFAULT_MODELS),
      detail: `Codex CLI · ${CODEX_DEFAULT_MODELS.length} models`,
    },
    "byok-openai": {
      id: "byok-openai",
      installed: true,
      authenticated: true,
      available: true,
      authMethod: "openai-api-key",
      accountLabel: "OpenAI BYOK",
      endpointLabel: "https://api.openai.com",
      availableModels: BYOK_OPENAI_DEFAULT_MODELS.length,
      models: structuredClone(BYOK_OPENAI_DEFAULT_MODELS),
      detail: `https://api.openai.com · ${BYOK_OPENAI_DEFAULT_MODELS.length} models`,
    },
    "byok-anthropic": {
      id: "byok-anthropic",
      installed: true,
      authenticated: true,
      available: true,
      authMethod: "anthropic-api-key",
      accountLabel: "Anthropic BYOK",
      endpointLabel: "https://api.anthropic.com",
      availableModels: BYOK_ANTHROPIC_DEFAULT_MODELS.length,
      models: structuredClone(BYOK_ANTHROPIC_DEFAULT_MODELS),
      detail: `https://api.anthropic.com · ${BYOK_ANTHROPIC_DEFAULT_MODELS.length} models`,
    },
    ollama: {
      id: "ollama",
      installed: true,
      authenticated: true,
      available: true,
      authMethod: "local-loopback",
      accountLabel: "Ollama",
      endpointLabel: "http://127.0.0.1:11434",
      availableModels: OLLAMA_DEFAULT_MODELS.length,
      models: structuredClone(OLLAMA_DEFAULT_MODELS),
      detail: `http://127.0.0.1:11434 · ${OLLAMA_DEFAULT_MODELS.length} models`,
    },
    mlx: {
      id: "mlx",
      installed: true,
      authenticated: true,
      available: true,
      authMethod: "local-loopback",
      accountLabel: "Apple Silicon MLX",
      endpointLabel: "http://127.0.0.1:8080",
      availableModels: MLX_DEFAULT_MODELS.length,
      models: structuredClone(MLX_DEFAULT_MODELS),
      detail: `http://127.0.0.1:8080 · ${MLX_DEFAULT_MODELS.length} models`,
    },
  };

  return {
    async status() {
      return {
        ...structuredClone(templates[id]),
        checkedAt: new Date().toISOString(),
      };
    },
  };
}

function createMockCopilotModelCatalog(): CopilotModelCatalog {
  return {
    async snapshot() {
      return {
        models: structuredClone(SESSION_SETTINGS_OPTIONS.models),
        source: "fallback",
        refreshedAt: new Date().toISOString(),
        stale: false,
        detail: "Mock model catalog",
      } satisfies ModelCatalogSnapshot;
    },
  };
}

async function requireAgentRuntimeReady(
  runtime: AgentRuntime,
  runtimeManagers: DeskRuntimeManagers,
): Promise<void> {
  if (runtime === "copilot") return;

  if (runtime === "claude") {
    const status = await runtimeManagers.claude.status();
    if (!status.installed) {
      throw new ClientSafeError(503, "claude_not_installed", "Claude Code CLI is not installed on this Desk host.");
    }
    if (!status.authenticated) {
      throw new ClientSafeError(
        409,
        "claude_auth_required",
        "Sign in with 'claude auth login' or configure ANTHROPIC_API_KEY to use Claude Code.",
      );
    }
    return;
  }

  const status = await runtimeManagers[runtime].status();
  if (runtime === "codex") {
    if (!status.installed) {
      throw new ClientSafeError(503, "codex_not_installed", "Codex CLI is not installed on this Desk host.");
    }
    if (!status.authenticated) {
      throw new ClientSafeError(
        409,
        "codex_auth_required",
        "Sign in with 'codex login' or configure OPENAI_API_KEY to use Codex CLI.",
      );
    }
    return;
  }

  if (runtime === "byok-openai" || runtime === "byok-anthropic") {
    if (!status.available || !status.authenticated) {
      throw new ClientSafeError(
        409,
        "byok_not_configured",
        status.detail ?? "Configure the provider API key before using this BYOK runtime.",
      );
    }
    return;
  }

  if (!status.available) {
    throw new ClientSafeError(
      503,
      "local_llm_unavailable",
      status.detail ?? "Local LLM endpoint is not enabled or not reachable.",
    );
  }
}

function claudeRuntimeDetail(status: ClaudeRuntimeStatus): string {
  if (!status.installed) return "Claude Code CLI is not installed.";
  if (!status.authenticated) return "Run 'claude auth login' or set ANTHROPIC_API_KEY.";
  const account = status.accountLabel ?? "Claude Code";
  const models = status.availableModels === undefined ? "" : ` · ${status.availableModels} models`;
  return `${account}${models}`;
}

async function collectAgentRuntimes(
  runtimeManagers: DeskRuntimeManagers,
  modelCatalog: ModelCatalogSnapshot,
  refresh = false,
): Promise<AgentRuntimeAvailability[]> {
  const [claudeRes, codexRes, byokOpenAiRes, byokAnthropicRes, ollamaRes, mlxRes] = await Promise.allSettled([
    runtimeManagers.claude.status(refresh),
    runtimeManagers.codex.status(refresh),
    runtimeManagers["byok-openai"].status(refresh),
    runtimeManagers["byok-anthropic"].status(refresh),
    runtimeManagers.ollama.status(refresh),
    runtimeManagers.mlx.status(refresh),
  ]);

  const claudeStatus: ClaudeRuntimeStatus = claudeRes.status === "fulfilled"
    ? claudeRes.value
    : { installed: false, authenticated: false, checkedAt: new Date().toISOString() };

  const adapterMap: Partial<Record<Exclude<AgentRuntime, "copilot" | "claude">, RuntimeAdapterStatus>> = {
    codex: codexRes.status === "fulfilled" ? codexRes.value : undefined,
    "byok-openai": byokOpenAiRes.status === "fulfilled" ? byokOpenAiRes.value : undefined,
    "byok-anthropic": byokAnthropicRes.status === "fulfilled" ? byokAnthropicRes.value : undefined,
    ollama: ollamaRes.status === "fulfilled" ? ollamaRes.value : undefined,
    mlx: mlxRes.status === "fulfilled" ? mlxRes.value : undefined,
  };

  return AGENT_RUNTIME_OPTIONS.map((option): AgentRuntimeAvailability => {
    if (option.id === "copilot") {
      const copilotModels = modelCatalog.models.filter((model) => model.runtimes.includes("copilot"));
      return {
        ...option,
        available: true,
        authenticated: true,
        detail: modelCatalog.source === "github-copilot"
          ? `GitHub Copilot · ${copilotModels.length} models`
          : (modelCatalog.detail ?? "GitHub Copilot CLI"),
        models: copilotModels,
      };
    }

    if (option.id === "claude") {
      const available = claudeStatus.installed && claudeStatus.authenticated;
      return {
        ...option,
        available,
        authenticated: claudeStatus.authenticated,
        ...(claudeStatus.currentVersion ? { version: claudeStatus.currentVersion } : {}),
        detail: claudeRuntimeDetail(claudeStatus),
        ...(available ? { models: structuredClone(BYOK_ANTHROPIC_DEFAULT_MODELS) } : {}),
      };
    }

    const status = adapterMap[option.id];
    if (!status) {
      return {
        ...option,
        available: false,
        authenticated: false,
        detail: `${option.label} status check failed.`,
      };
    }

    return {
      ...option,
      available: status.available,
      authenticated: status.authenticated,
      ...(status.currentVersion ? { version: status.currentVersion } : {}),
      ...(status.detail ? { detail: status.detail } : {}),
      ...(status.endpointLabel ? { endpointLabel: status.endpointLabel } : {}),
      ...(status.models ? { models: status.models } : {}),
    };
  });
}

function mergeRuntimeModels(
  catalogModels: SessionModelOption[],
  agentRuntimes: AgentRuntimeAvailability[],
): SessionModelOption[] {
  const byId = new Map<string, SessionModelOption>();
  for (const model of catalogModels) {
    byId.set(model.id, { ...model, runtimes: [...new Set(model.runtimes)] });
  }

  const autoModel = byId.get("auto");
  if (autoModel) {
    const autoRuntimes = new Set<AgentRuntime>(autoModel.runtimes);
    for (const runtime of agentRuntimes) {
      if (runtime.available && (runtime.id === "copilot" || runtime.id === "claude" || runtime.id === "codex")) {
        autoRuntimes.add(runtime.id);
      }
    }
    autoModel.runtimes = [...autoRuntimes];
  }

  for (const runtime of agentRuntimes) {
    if (!runtime.available || !runtime.models?.length) continue;
    for (const model of runtime.models) {
      const existing = byId.get(model.id);
      if (existing) {
        const merged = new Set<AgentRuntime>([...existing.runtimes, ...model.runtimes, runtime.id]);
        existing.runtimes = [...merged];
      } else {
        const runtimes = new Set<AgentRuntime>([...model.runtimes, runtime.id]);
        byId.set(model.id, { ...model, runtimes: [...runtimes] });
      }
    }
  }

  return [...byId.values()];
}

export interface DeskServer {
  server: http.Server;
  supervisor: SessionSupervisor;
  auth: AuthService;
  listen(): Promise<{ port: number; host: string; unixSocket?: string }>;
  close(): Promise<void>;
}

export interface DeskServerOptions {
  authProvider?: GitHubOAuthProvider;
  pluginManager?: CopilotPluginManager;
  copilotRuntimeManager?: CopilotRuntimeManager;
  claudeRuntimeManager?: ClaudeRuntimeManager;
  runtimeManagers?: Partial<Record<Exclude<AgentRuntime, "copilot" | "claude">, RuntimeAdapterManager>>;
  runners?: Partial<Record<AgentRuntime, AcpRunner>>;
  copilotModelCatalog?: CopilotModelCatalog;
  reviewManager?: WorkspaceReviewManager;
  checkpointManager?: WorkspaceCheckpointManager;
  workspaceManager?: WorkspaceManager;
  projectProvisioner?: WorkspaceProjectProvisioner;
  deliveryManager?: DeliveryManager;
  webRoot?: string;
  wsHeartbeatIntervalMs?: number;
}

export function createDeskServer(config: DeskServerConfig, logger: Logger, options: DeskServerOptions = {}): DeskServer {
  const copilotModelCatalog = options.copilotModelCatalog
    ?? (config.mode === "mock"
      ? createMockCopilotModelCatalog()
      : createCopilotModelCatalog(config.copilotExecutable));

  const copilotRunner = options.runners?.copilot
    ?? (config.mode === "live"
      ? createCopilotAcpRunner(config.copilotExecutable, config.copilotResumeTimeoutMs)
      : createMockAcpRunner());

  const runners: Partial<Record<AgentRuntime, AcpRunner>> = config.mode === "mock"
    ? {
        copilot: copilotRunner,
        claude: options.runners?.claude ?? createMockAcpRunner(),
        codex: options.runners?.codex ?? createMockAcpRunner(),
        "byok-openai": options.runners?.["byok-openai"] ?? createMockAcpRunner(),
        "byok-anthropic": options.runners?.["byok-anthropic"] ?? createMockAcpRunner(),
        ollama: options.runners?.ollama ?? createMockAcpRunner(),
        mlx: options.runners?.mlx ?? createMockAcpRunner(),
      }
    : {
        copilot: copilotRunner,
        claude: options.runners?.claude ?? createClaudeAgentRunner({
          claudeExecutable: config.claudeExecutable,
          apiKey: config.claudeApiKey,
        }),
        codex: options.runners?.codex ?? createCodexAgentRunner({
          codexExecutable: config.codexExecutable ?? "codex",
          apiKey: config.codexApiKey,
        }),
        ...(options.runners?.["byok-openai"]
          ? { "byok-openai": options.runners["byok-openai"] }
          : config.byokOpenAi
            ? { "byok-openai": createByokOpenAiRunner(config.byokOpenAi) }
            : {}),
        ...(options.runners?.["byok-anthropic"]
          ? { "byok-anthropic": options.runners["byok-anthropic"] }
          : config.byokAnthropic
            ? { "byok-anthropic": createByokAnthropicRunner(config.byokAnthropic) }
            : {}),
        ...(options.runners?.ollama
          ? { ollama: options.runners.ollama }
          : config.ollama?.enabled
            ? { ollama: createOllamaRunner(config.ollama) }
            : {}),
        ...(options.runners?.mlx
          ? { mlx: options.runners.mlx }
          : config.mlx?.enabled
            ? { mlx: createMlxRunner(config.mlx) }
            : {}),
      };

  const store = createSessionStore({ databaseFile: config.databaseFile, legacyStateFile: config.stateFile });
  const workspaceManager = options.workspaceManager ?? new GitWorkspaceManager({
    projectRoots: config.projectRoots,
    worktreeRoot: config.worktreeRoot,
  });
  const workspaceRoots = config.worktreeRoot
    ? [...config.projectRoots, config.worktreeRoot]
    : config.projectRoots;
  const supervisor = new SessionSupervisor({
    runner: copilotRunner,
    runners,
    projectRoots: config.projectRoots,
    promptTimeoutMs: config.promptTimeoutMs,
    maxConcurrentSessions: config.maxConcurrentSessions,
    alwaysApproveGitPush: config.alwaysApproveGitPush ?? true,
    logger,
    store,
    workspaceManager,
  });
  const pushService = new PushService(config.push, store, config.auth.publicOrigin, logger);
  pushService.start(supervisor);
  const authProvider =
    options.authProvider ??
    (config.auth.mode === "github-tailscale"
      ? createGitHubOAuthProvider(config.auth.githubClientId, config.auth.githubClientSecret)
      : createFakeProvider());
  const auth = new AuthService(config.auth, authProvider);
  const pluginManager = options.pluginManager ?? createCopilotPluginManager(config.copilotExecutable);
  const copilotRuntimeManager = options.copilotRuntimeManager
    ?? createCopilotRuntimeManager(config.copilotExecutable);
  const runtimeManagers: DeskRuntimeManagers = {
    claude: options.claudeRuntimeManager
      ?? (config.mode === "mock"
        ? createMockClaudeRuntimeManager()
        : createClaudeRuntimeManager(config.claudeExecutable ?? "claude", { apiKey: config.claudeApiKey })),
    codex: options.runtimeManagers?.codex
      ?? (config.mode === "mock"
        ? createMockAdapterManager("codex")
        : createCodexRuntimeManager(config.codexExecutable ?? "codex", { apiKey: config.codexApiKey })),
    "byok-openai": options.runtimeManagers?.["byok-openai"]
      ?? (config.mode === "mock"
        ? createMockAdapterManager("byok-openai")
        : createByokRuntimeManager("byok-openai", config.byokOpenAi)),
    "byok-anthropic": options.runtimeManagers?.["byok-anthropic"]
      ?? (config.mode === "mock"
        ? createMockAdapterManager("byok-anthropic")
        : createByokRuntimeManager("byok-anthropic", config.byokAnthropic)),
    ollama: options.runtimeManagers?.ollama
      ?? (config.mode === "mock"
        ? createMockAdapterManager("ollama")
        : createOllamaRuntimeManager(config.ollama)),
    mlx: options.runtimeManagers?.mlx
      ?? (config.mode === "mock"
        ? createMockAdapterManager("mlx")
        : createMlxRuntimeManager(config.mlx)),
  };
  const reviewManager = options.reviewManager ?? createWorkspaceReviewManager(workspaceRoots);
  const checkpointManager = options.checkpointManager ?? createWorkspaceCheckpointManager(workspaceRoots);
  const projectProvisioner = options.projectProvisioner ?? createWorkspaceProjectProvisioner(config.projectRoots);
  const runtimeCenter = new RuntimeCenter({
    allowedPorts: config.previewPorts ?? [3000, 4173, 5173, 8000, 8080, 8888],
    previewOrigin: config.previewOrigin,
    appOrigin: config.auth.publicOrigin,
  });
  const deliveryManager = options.deliveryManager ?? new DeliveryManager();
  const webRoot = options.webRoot ?? path.resolve(__dirname, "../../../dist/web");
  const wsHeartbeatIntervalMs = options.wsHeartbeatIntervalMs ?? 20_000;

  if (config.auth.mode === "local-dev") {
    logger.warn({ event: "auth.local_dev_bypass.enabled", bind: config.host });
  }

  const server = http.createServer((request, response) => {
    void handleRequest(config, supervisor, auth, pluginManager, copilotRuntimeManager, runtimeManagers, copilotModelCatalog, reviewManager, checkpointManager, workspaceManager, projectProvisioner, runtimeCenter, pushService, deliveryManager, workspaceRoots, webRoot, request, response).catch((error) => {
      sendError(response, error, logger);
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  const previewWss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    void (async () => {
      try {
        const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
        const previewMatch = url.pathname.match(/^\/preview\/([^/]+)(\/.*)?$/);
        if (previewMatch) {
          if (!requestUsesPreviewOrigin(config, request)) throw new ClientSafeError(404, "not_found", "Route not found.");
          auth.requireUser(request);
          bridgePreviewWebSocket(
            previewWss,
            runtimeCenter,
            auth,
            request,
            socket,
            head,
            previewMatch[1],
            `${previewMatch[2] ?? "/"}${url.search}`,
            wsHeartbeatIntervalMs,
          );
          return;
        }
        if (requestUsesPreviewOrigin(config, request) || url.pathname !== "/ws") {
          throw new ClientSafeError(404, "not_found", "Route not found.");
        }
        auth.validateOrigin(request);
        auth.requireUser(request);
        const activityScope = url.searchParams.get("scope") === "sessions";
        const sessionId = url.searchParams.get("sessionId");
        if (!activityScope && !sessionId) throw new ClientSafeError(400, "missing_session_id", "Session id is required.");
        wss.handleUpgrade(request, socket, head, (ws) => {
          let unsubscribe: () => void = () => undefined;
          let wsCleanedUp = false;
          const heartbeat = setInterval(() => {
            if (ws.readyState === ws.OPEN) ws.ping();
          }, wsHeartbeatIntervalMs);
          logger.info({ event: "ws.connected", scope: activityScope ? "sessions" : "session", sessionId });
          const cleanupWs = (code?: number) => {
            if (wsCleanedUp) return;
            wsCleanedUp = true;
            clearInterval(heartbeat);
            unsubscribe();
            logger.info({ event: "ws.closed", scope: activityScope ? "sessions" : "session", sessionId, code });
          };
          try {
            const sendAuthenticated = (message: unknown) => {
              if (ws.readyState !== ws.OPEN) return;
              try {
                auth.requireUser(request);
                ws.send(JSON.stringify(message));
              } catch {
                unsubscribe();
                ws.close(1008, "authentication_expired");
              }
            };
            unsubscribe = activityScope
              ? supervisor.subscribeActivity((state) => sendAuthenticated({ type: "sessions", state }))
              : supervisor.subscribe(sessionId!, (event) => sendAuthenticated({ type: "event", event }));
          } catch (error) {
            ws.send(JSON.stringify({ type: "error", error: serializeError(error) }));
            ws.close();
          }
          ws.on("close", (code) => cleanupWs(code));
          ws.on("error", () => cleanupWs());
        });
      } catch {
        socket.destroy();
      }
    })();
  });

  return {
    server,
    supervisor,
    auth,
    async listen() {
      if (config.unixSocket) {
        await prepareUnixSocket(config.unixSocket);
        return new Promise((resolve, reject) => {
          const onError = (error: Error) => reject(error);
          server.once("error", onError);
          server.listen(config.unixSocket, () => {
            void (async () => {
              try {
                try {
                  await fs.chmod(config.unixSocket!, 0o600);
                } catch (chmodError) {
                  const code = typeof chmodError === "object" && chmodError && "code" in chmodError
                    ? String((chmodError as NodeJS.ErrnoException).code)
                    : undefined;
                  if (code === "EINVAL" || code === "EOPNOTSUPP") {
                    logger.warn({
                      event: "server.unix_socket.chmod_unsupported",
                      unixSocket: config.unixSocket,
                      code,
                    });
                  } else {
                    throw chmodError;
                  }
                }
                server.off("error", onError);
                logger.info({
                  event: "server.listening",
                  transport: "unix",
                  unixSocket: config.unixSocket,
                  mode: config.mode,
                  authMode: config.auth.mode,
                });
                resolve({ host: config.host, port: config.port, unixSocket: config.unixSocket });
              } catch (error) {
                server.close(() => reject(error));
              }
            })();
          });
        });
      }
      return new Promise((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once("error", onError);
        server.listen(config.port, config.host, () => {
          server.off("error", onError);
          const address = server.address();
          const port = typeof address === "object" && address ? address.port : config.port;
          logger.info({ event: "server.listening", transport: "tcp", host: config.host, port, mode: config.mode, authMode: config.auth.mode });
          resolve({ host: config.host, port });
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        wss.close();
        previewWss.close();
        pushService.stop();
        void supervisor.shutdown().then(
          () => server.close((error) => {
            if (error) {
              reject(error);
              return;
            }
            void cleanupUnixSocket(config.unixSocket).finally(resolve);
          }),
          reject,
        );
      });
    },
  };
}

async function prepareUnixSocket(socketPath: string): Promise<void> {
  await fs.mkdir(path.dirname(socketPath), { recursive: true });
  try {
    const stat = await fs.lstat(socketPath);
    if (!stat.isSocket()) {
      throw new ClientSafeError(500, "unsafe_unix_socket_path", "DESK_UNIX_SOCKET exists and is not a Unix socket.");
    }
    const active = await canConnectUnixSocket(socketPath);
    if (active) {
      throw new ClientSafeError(500, "unix_socket_in_use", "DESK_UNIX_SOCKET is already accepting connections.");
    }
    await fs.unlink(socketPath);
  } catch (error) {
    if (error instanceof ClientSafeError) throw error;
    if (typeof error === "object" && error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

function canConnectUnixSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: "/health", method: "GET", timeout: 250 }, (response) => {
      response.resume();
      response.on("end", () => resolve(true));
    });
    request.on("timeout", () => {
      request.destroy();
      reject(new ClientSafeError(500, "unix_socket_probe_timeout", "DESK_UNIX_SOCKET probe timed out."));
    });
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
      else reject(error);
    });
    request.end();
  });
}

async function cleanupUnixSocket(socketPath: string | undefined): Promise<void> {
  if (!socketPath) return;
  try {
    const stat = await fs.lstat(socketPath);
    if (stat.isSocket()) await fs.unlink(socketPath);
  } catch {
    // Best-effort shutdown cleanup only.
  }
}

async function handleRequest(
  config: DeskServerConfig,
  supervisor: SessionSupervisor,
  auth: AuthService,
  pluginManager: CopilotPluginManager,
  copilotRuntimeManager: CopilotRuntimeManager,
  runtimeManagers: DeskRuntimeManagers,
  copilotModelCatalog: CopilotModelCatalog,
  reviewManager: WorkspaceReviewManager,
  checkpointManager: WorkspaceCheckpointManager,
  workspaceManager: WorkspaceManager,
  projectProvisioner: WorkspaceProjectProvisioner,
  runtimeCenter: RuntimeCenter,
  pushService: PushService,
  deliveryManager: DeliveryManager,
  workspaceRoots: string[],
  webRoot: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  if (request.method === "GET" && url.pathname === "/health") {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (requestUsesPreviewOrigin(config, request)) {
    await handlePreviewOriginRequest(config, supervisor, auth, runtimeCenter, url, request, response);
    return;
  }

  if (request.method === "GET" && url.pathname === "/auth/login") {
    const redirect = await auth.startLogin(request, response);
    response.writeHead(302, { location: redirect.toString(), "cache-control": "no-store" });
    response.end();
    return;
  }

  if (request.method === "GET" && url.pathname === "/auth/github/callback") {
    await auth.completeLogin(request, response, new URL(request.url ?? "/", config.auth.publicOrigin));
    response.writeHead(302, { location: "/", "cache-control": "no-store" });
    response.end();
    return;
  }

  if (request.method === "POST" || request.method === "DELETE") {
    auth.validateOrigin(request);
  }

  if (request.method === "POST" && url.pathname === "/auth/logout") {
    auth.requireUser(request);
    auth.requireCsrf(request);
    auth.logout(request, response);
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "GET" && url.pathname === "/ready") {
    auth.requireUser(request);
    sendJson(response, 200, {
      ok: true,
      mode: config.mode,
      bind: config.host,
      authMode: config.auth.mode,
      projectRoots: config.projectRoots,
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/auth/me") {
    const user = auth.requireUser(request);
    sendJson(response, 200, {
      user,
      authMode: config.auth.mode,
      csrfToken: config.auth.mode === "local-dev" ? "local-dev-csrf" : authCsrfFromRequest(request),
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/bootstrap") {
    const user = auth.requireUser(request);
    const modelCatalog = await copilotModelCatalog.snapshot();
    const agentRuntimes = await collectAgentRuntimes(runtimeManagers, modelCatalog, false);
    const mergedModels = mergeRuntimeModels(modelCatalog.models, agentRuntimes);
    sendJson(response, 200, {
      mode: config.mode,
      authMode: config.auth.mode,
      user,
      settingsOptions: { ...SESSION_SETTINGS_OPTIONS, models: mergedModels },
      modelCatalog,
      agentRuntimes,
      alwaysApproveGitPush: config.alwaysApproveGitPush ?? true,
      projectRoots: config.projectRoots,
      projects: await listWorkspaceProjects(config.projectRoots),
      sessions: supervisor.listSessions(),
      maxConcurrentSessions: supervisor.maxConcurrentSessions,
      worktreesEnabled: Boolean(config.worktreeRoot),
      previewEnabled: runtimeCenter.enabled,
      previewOrigin: runtimeCenter.previewOrigin,
      pushEnabled: pushService.enabled,
      vapidPublicKey: pushService.publicKey,
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/runtimes") {
    auth.requireUser(request);
    const refresh = url.searchParams.get("refresh") === "1";
    const modelCatalog = await copilotModelCatalog.snapshot(refresh);
    const runtimes = await collectAgentRuntimes(runtimeManagers, modelCatalog, refresh);
    sendJson(response, 200, {
      runtimes,
      refreshedAt: new Date().toISOString(),
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/directories") {
    auth.requireUser(request);
    const directoryPath = url.searchParams.get("path");
    if (!directoryPath) throw new ClientSafeError(400, "missing_workspace_path", "Workspace path is required.");
    sendJson(response, 200, await listWorkspaceDirectories(directoryPath, workspaceRoots));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/projects") {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ kind?: unknown; root?: unknown; name?: unknown; repository?: unknown }>(request);
    const project = await projectProvisioner.provision(body);
    sendJson(response, 201, {
      project,
      projects: await listWorkspaceProjects(config.projectRoots),
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/workspace/inspect") {
    auth.requireUser(request);
    const projectRoot = url.searchParams.get("path");
    if (!projectRoot) throw new ClientSafeError(400, "missing_workspace_path", "Workspace path is required.");
    sendJson(response, 200, workspaceManager.inspect(projectRoot));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/workspace/review") {
    auth.requireUser(request);
    sendJson(response, 200, await reviewManager.review(url.searchParams.get("path")));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/plugins") {
    auth.requireUser(request);
    sendJson(response, 200, await pluginManager.list());
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/copilot/runtime") {
    auth.requireUser(request);
    sendJson(response, 200, await copilotRuntimeManager.status(url.searchParams.get("refresh") === "1"));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/models") {
    auth.requireUser(request);
    sendJson(response, 200, await copilotModelCatalog.snapshot(url.searchParams.get("refresh") === "1"));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/claude/runtime") {
    auth.requireUser(request);
    sendJson(response, 200, await runtimeManagers.claude.status(url.searchParams.get("refresh") === "1"));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/push/subscriptions") {
    const user = auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ subscription?: unknown }>(request);
    pushService.subscribe(user.githubId, body.subscription);
    sendJson(response, 201, { ok: true });
    return;
  }

  if (request.method === "DELETE" && url.pathname === "/api/push/subscriptions") {
    const user = auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ endpoint?: unknown }>(request);
    pushService.unsubscribe(user.githubId, body.endpoint);
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/plugins/install") {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ source?: unknown }>(request);
    sendJson(response, 200, await pluginManager.install(body.source));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/plugins/update") {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ name?: unknown }>(request);
    sendJson(response, 200, body.name === undefined ? await pluginManager.updateAll() : await pluginManager.update(body.name));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/plugins/uninstall") {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ name?: unknown }>(request);
    sendJson(response, 200, await pluginManager.uninstall(body.name));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/copilot/runtime/update") {
    auth.requireUser(request);
    auth.requireCsrf(request);
    sendJson(response, 200, await copilotRuntimeManager.update());
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/uploads") {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const upload = await readUploadForm(request);
    const files = await saveWorkspaceUploads(upload.projectRoot, workspaceRoots, upload.files);
    sendJson(response, 201, { files });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/sessions") {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{
      projectRoot?: string;
      settings?: unknown;
      mode?: unknown;
      workspaceStrategy?: unknown;
      runtime?: unknown;
    }>(request);
    const projectRoot = body.projectRoot ?? config.projectRoots[0];
    if (!projectRoot) throw new ClientSafeError(400, "missing_project_root", "Project root is required.");
    const runtime = validateAgentRuntime(body.runtime);
    await requireAgentRuntimeReady(runtime, runtimeManagers);
    sendJson(response, 201, supervisor.createSession(projectRoot, body.settings, body.mode, body.workspaceStrategy, runtime));
    return;
  }

  const handoffMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/handoff$/);
  if (request.method === "POST" && handoffMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ runtime?: unknown }>(request);
    const runtime = validateAgentRuntime(body.runtime);
    await requireAgentRuntimeReady(runtime, runtimeManagers);
    sendJson(response, 200, await supervisor.handoff(handoffMatch[1], runtime));
    return;
  }

  const historyMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
  if (request.method === "GET" && historyMatch) {
    auth.requireUser(request);
    const beforeValue = url.searchParams.get("before");
    const limitValue = url.searchParams.get("limit");
    const before = beforeValue === null ? undefined : Number(beforeValue);
    const limit = limitValue === null ? 250 : Number(limitValue);
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
      throw new ClientSafeError(400, "invalid_event_cursor", "Event history cursor is invalid.");
    }
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new ClientSafeError(400, "invalid_event_limit", "Event history limit is invalid.");
    }
    sendJson(response, 200, supervisor.listEventHistory(historyMatch[1], before, limit));
    return;
  }

  const runtimeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runtime$/);
  if (request.method === "GET" && runtimeMatch) {
    auth.requireUser(request);
    const snapshot = supervisor.getSnapshot(runtimeMatch[1]);
    sendJson(response, 200, await runtimeCenter.snapshot(snapshot.sessionId, snapshot.projectRoot));
    return;
  }

  const deliveryMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/delivery$/);
  if (request.method === "GET" && deliveryMatch) {
    auth.requireUser(request);
    const snapshot = supervisor.getSnapshot(deliveryMatch[1]);
    sendJson(response, 200, deliveryManager.status(snapshot.workspace));
    return;
  }

  const deliveryActionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/delivery\/(commit|push|pull-request|merge)$/);
  if (request.method === "POST" && deliveryActionMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const snapshot = supervisor.getSnapshot(deliveryActionMatch[1]);
    if (snapshot.runnerActive || snapshot.promptActive) {
      throw new ClientSafeError(409, "delivery_session_active", "Stop the live Copilot session before changing Git or GitHub state.");
    }
    const body = await readJson<Record<string, unknown>>(request);
    const action = deliveryActionMatch[2];
    const status = action === "commit"
      ? deliveryManager.commit(snapshot.workspace, body.message)
      : action === "push"
        ? deliveryManager.push(snapshot.workspace)
        : action === "pull-request"
          ? deliveryManager.createPullRequest(snapshot.workspace, body.title, body.body, body.draft)
          : deliveryManager.merge(snapshot.workspace, body.confirmation, body.method);
    sendJson(response, 200, status);
    return;
  }

  const createPreviewMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/previews$/);
  if (request.method === "POST" && createPreviewMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    supervisor.getSnapshot(createPreviewMatch[1]);
    const body = await readJson<{ port?: unknown; label?: unknown }>(request);
    sendJson(response, 201, await runtimeCenter.register(createPreviewMatch[1], body.port, body.label));
    return;
  }

  const deletePreviewMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/previews\/([^/]+)$/);
  if (request.method === "DELETE" && deletePreviewMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    supervisor.getSnapshot(deletePreviewMatch[1]);
    runtimeCenter.remove(deletePreviewMatch[1], deletePreviewMatch[2]);
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return;
  }

  const promptMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/);
  if (request.method === "POST" && promptMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ text?: string; mode?: unknown }>(request);
    if (!body.text?.trim()) throw new ClientSafeError(400, "empty_prompt", "Prompt text is required.");
    const mode = body.mode === undefined ? undefined : validateCopilotMode(body.mode);
    void supervisor.prompt(promptMatch[1], body.text, mode).catch(() => undefined);
    sendJson(response, 202, supervisor.getSnapshot(promptMatch[1]));
    return;
  }

  const projectMemoryMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/project-memory$/);
  if (request.method === "GET" && projectMemoryMatch) {
    auth.requireUser(request);
    sendJson(response, 200, { entries: supervisor.listProjectMemory(projectMemoryMatch[1]) });
    return;
  }
  if (request.method === "POST" && projectMemoryMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ text?: unknown }>(request);
    sendJson(response, 201, { entries: supervisor.addProjectMemory(projectMemoryMatch[1], body.text) });
    return;
  }

  const checkpointsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/checkpoints$/);
  if (request.method === "GET" && checkpointsMatch) {
    auth.requireUser(request);
    const snapshot = supervisor.getSnapshot(checkpointsMatch[1]);
    sendJson(response, 200, { checkpoints: await checkpointManager.list(snapshot.projectRoot, snapshot.sessionId) });
    return;
  }
  if (request.method === "POST" && checkpointsMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const snapshot = supervisor.getSnapshot(checkpointsMatch[1]);
    if (snapshot.promptActive) {
      throw new ClientSafeError(409, "checkpoint_prompt_active", "Wait for the current Copilot turn before creating a checkpoint.");
    }
    const body = await readJson<{ label?: unknown }>(request);
    sendJson(response, 201, {
      checkpoints: await checkpointManager.create(snapshot.projectRoot, snapshot.sessionId, body.label),
    });
    return;
  }

  const checkpointActionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/checkpoints\/([^/]+)(?:\/(restore))?$/);
  if (request.method === "POST" && checkpointActionMatch?.[3] === "restore") {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const snapshot = supervisor.getSnapshot(checkpointActionMatch[1]);
    if (snapshot.runnerActive || snapshot.promptActive) {
      throw new ClientSafeError(409, "checkpoint_runner_active", "Stop the Copilot runner before restoring files.");
    }
    sendJson(response, 200, await checkpointManager.restore(
      snapshot.projectRoot,
      snapshot.sessionId,
      checkpointActionMatch[2],
    ));
    return;
  }
  if (request.method === "DELETE" && checkpointActionMatch && !checkpointActionMatch[3]) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const snapshot = supervisor.getSnapshot(checkpointActionMatch[1]);
    sendJson(response, 200, {
      checkpoints: await checkpointManager.remove(snapshot.projectRoot, snapshot.sessionId, checkpointActionMatch[2]),
    });
    return;
  }

  const deleteProjectMemoryMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/project-memory\/([^/]+)$/);
  if (request.method === "DELETE" && deleteProjectMemoryMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    sendJson(response, 200, {
      entries: supervisor.deleteProjectMemory(deleteProjectMemoryMatch[1], deleteProjectMemoryMatch[2]),
    });
    return;
  }

  const queueMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/queue\/([^/]+)$/);
  if (request.method === "POST" && queueMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ action?: "steer" | "prioritize" | "remove" }>(request);
    if (body.action !== "steer" && body.action !== "prioritize" && body.action !== "remove") {
      throw new ClientSafeError(400, "invalid_queue_action", "Queue action is not supported.");
    }
    sendJson(response, 200, await supervisor.managePromptQueue(queueMatch[1], queueMatch[2], body.action));
    return;
  }

  const compactMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/compact$/);
  if (request.method === "POST" && compactMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ focus?: unknown }>(request);
    await supervisor.compact(compactMatch[1], body.focus);
    sendJson(response, 200, supervisor.getSnapshot(compactMatch[1]));
    return;
  }

  const modelMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/model$/);
  if (request.method === "PATCH" && modelMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ model?: unknown }>(request);
    sendJson(response, 200, await supervisor.updateModel(modelMatch[1], body.model));
    return;
  }

  const cancelMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/cancel$/);
  if (request.method === "POST" && cancelMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    await supervisor.cancel(cancelMatch[1]);
    sendJson(response, 200, supervisor.getSnapshot(cancelMatch[1]));
    return;
  }

  const stopMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
  if (request.method === "POST" && stopMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    sendJson(response, 200, await supervisor.stop(stopMatch[1], "user_stopped"));
    return;
  }

  const cleanupWorktreeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/worktree\/cleanup$/);
  if (request.method === "POST" && cleanupWorktreeMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ force?: unknown }>(request);
    if (body.force !== undefined && typeof body.force !== "boolean") {
      throw new ClientSafeError(400, "invalid_worktree_cleanup", "Worktree force must be true or false.");
    }
    sendJson(response, 200, supervisor.cleanupWorkspace(cleanupWorktreeMatch[1], body.force === true));
    return;
  }

  const disposeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (request.method === "PATCH" && disposeMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ name?: unknown; pinned?: unknown }>(request);
    sendJson(response, 200, supervisor.updateMetadata(disposeMatch[1], body));
    return;
  }
  if (request.method === "DELETE" && disposeMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    await supervisor.dispose(disposeMatch[1]);
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return;
  }

  const approvalMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/approvals\/([^/]+)$/);
  if (request.method === "POST" && approvalMatch) {
    auth.requireUser(request);
    auth.requireCsrf(request);
    const body = await readJson<{ optionId?: string }>(request);
    if (!body.optionId?.trim()) {
      throw new ClientSafeError(400, "invalid_approval_option", "Choose an approval option.");
    }
    supervisor.resolveApproval(approvalMatch[1], approvalMatch[2], body.optionId);
    sendJson(response, 200, supervisor.getSnapshot(approvalMatch[1]));
    return;
  }

  if ((request.method === "GET" || request.method === "HEAD") && isApiOrAuthPath(url.pathname)) {
    throw new ClientSafeError(404, "not_found", "Route not found.");
  }

  if (request.method === "GET" || request.method === "HEAD") {
    try {
      auth.requireUser(request);
    } catch (error) {
      if (isUnauthenticated(error)) {
        redirectToLogin(response);
        return;
      }
      throw error;
    }
    await serveStatic(webRoot, url.pathname, response, request.method === "HEAD");
    return;
  }

  throw new ClientSafeError(404, "not_found", "Route not found.");
}

async function handlePreviewOriginRequest(
  config: DeskServerConfig,
  supervisor: SessionSupervisor,
  auth: AuthService,
  runtimeCenter: RuntimeCenter,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  auth.requireUser(request);
  const previewMatch = url.pathname.match(/^\/preview\/([^/]+)(\/.*)?$/);
  if (previewMatch) {
    const sessionId = runtimeCenter.sessionIdForPreview(previewMatch[1]);
    supervisor.getSnapshot(sessionId);
    await runtimeCenter.proxyHttp(previewMatch[1], `${previewMatch[2] ?? "/"}${url.search}`, request, response);
    return;
  }
  const artifactMatch = url.pathname.match(/^\/artifact\/([^/]+)\/(.+)$/);
  if ((request.method === "GET" || request.method === "HEAD") && artifactMatch) {
    const snapshot = supervisor.getSnapshot(decodeURIComponent(artifactMatch[1]));
    await runtimeCenter.serveArtifact(snapshot.sessionId, snapshot.projectRoot, artifactMatch[2], response, request.method === "HEAD");
    return;
  }
  if (request.method === "GET" && url.pathname === "/") {
    response.writeHead(404, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; frame-ancestors ${config.auth.publicOrigin}`,
    });
    response.end("Open previews from NAS Copilot Desk.");
    return;
  }
  throw new ClientSafeError(404, "not_found", "Route not found.");
}

function requestUsesPreviewOrigin(config: DeskServerConfig, request: IncomingMessage): boolean {
  if (!config.previewOrigin) return false;
  const forwarded = request.headers["x-forwarded-host"];
  const forwardedHost = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0]?.trim();
  const actualHost = (forwardedHost || request.headers.host || "").toLowerCase();
  return actualHost === new URL(config.previewOrigin).host.toLowerCase();
}

function bridgePreviewWebSocket(
  previewWss: WebSocketServer,
  runtimeCenter: RuntimeCenter,
  auth: AuthService,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  previewId: string,
  suffix: string,
  heartbeatMs: number,
): void {
  const upstreamUrl = runtimeCenter.upstreamWebSocketUrl(previewId, suffix);
  previewWss.handleUpgrade(request, socket, head, (browserSocket) => {
    const protocolHeader = request.headers["sec-websocket-protocol"];
    const protocols = typeof protocolHeader === "string"
      ? protocolHeader.split(",").map((item) => item.trim()).filter(Boolean)
      : [];
    const upstream = protocols.length > 0
      ? new WebSocket(upstreamUrl, protocols, { origin: new URL(upstreamUrl).origin })
      : new WebSocket(upstreamUrl, { origin: new URL(upstreamUrl).origin });
    const queued: Array<{ data: Buffer; binary: boolean }> = [];
    let closed = false;
    const heartbeat = setInterval(() => {
      try {
        auth.requireUser(request);
        if (browserSocket.readyState === WebSocket.OPEN) browserSocket.ping();
      } catch {
        browserSocket.close(1008, "authentication_expired");
      }
    }, heartbeatMs);
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      if (browserSocket.readyState === WebSocket.OPEN || browserSocket.readyState === WebSocket.CONNECTING) browserSocket.close();
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close();
    };
    browserSocket.on("message", (data, binary) => {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (upstream.readyState === WebSocket.OPEN) upstream.send(buffer, { binary });
      else if (upstream.readyState === WebSocket.CONNECTING && queued.length < 100) queued.push({ data: buffer, binary });
    });
    upstream.on("open", () => {
      for (const item of queued.splice(0)) upstream.send(item.data, { binary: item.binary });
    });
    upstream.on("message", (data, binary) => {
      if (browserSocket.readyState === WebSocket.OPEN) browserSocket.send(data, { binary });
    });
    upstream.on("unexpected-response", () => cleanup());
    upstream.on("error", () => cleanup());
    upstream.on("close", (code, reason) => {
      if (browserSocket.readyState === WebSocket.OPEN) browserSocket.close(code || 1011, reason.toString().slice(0, 120));
      cleanup();
    });
    browserSocket.on("error", cleanup);
    browserSocket.on("close", cleanup);
  });
}

async function readJson<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.length === 0) return {} as T;
  return JSON.parse(raw) as T;
}

async function readUploadForm(request: IncomingMessage): Promise<{ projectRoot: string; files: WorkspaceUploadInput[] }> {
  const contentType = request.headers["content-type"];
  if (!contentType?.toLowerCase().startsWith("multipart/form-data;")) {
    throw new ClientSafeError(415, "upload_content_type_required", "File uploads must use multipart form data.");
  }
  const raw = await readBoundedBody(request, MAX_UPLOAD_REQUEST_BYTES);
  let form: FormData;
  try {
    form = await new Request("http://localhost/api/uploads", {
      method: "POST",
      headers: { "content-type": contentType },
      body: Uint8Array.from(raw),
    }).formData();
  } catch {
    throw new ClientSafeError(400, "invalid_upload_form", "The upload form could not be read.");
  }
  const projectRoot = form.get("projectRoot");
  if (typeof projectRoot !== "string" || !projectRoot.trim()) {
    throw new ClientSafeError(400, "upload_project_root_required", "A working directory is required for uploads.");
  }
  const fileParts = form.getAll("files").filter((value): value is File => typeof value !== "string");
  if (fileParts.length === 0) {
    throw new ClientSafeError(400, "upload_files_required", "Choose at least one file to upload.");
  }
  if (fileParts.length > MAX_UPLOAD_FILES) {
    throw new ClientSafeError(413, "too_many_upload_files", `Upload up to ${MAX_UPLOAD_FILES} files at a time.`);
  }
  let totalBytes = 0;
  for (const file of fileParts) {
    if (file.size > MAX_UPLOAD_FILE_BYTES) {
      throw new ClientSafeError(413, "upload_file_too_large", "Each uploaded file must be 25 MB or smaller.");
    }
    totalBytes += file.size;
  }
  if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
    throw new ClientSafeError(413, "upload_batch_too_large", "Each upload batch must be 50 MB or smaller.");
  }
  const files = await Promise.all(fileParts.map(async (file) => ({
    name: file.name,
    type: file.type,
    data: new Uint8Array(await file.arrayBuffer()),
  })));
  return { projectRoot: projectRoot.trim(), files };
}

async function readBoundedBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new ClientSafeError(400, "invalid_content_length", "Upload content length is invalid.");
    }
    if (length > maxBytes) {
      throw new ClientSafeError(413, "upload_request_too_large", "The upload request must be 51 MB or smaller.");
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > maxBytes) {
      exceeded = true;
      chunks.length = 0;
    } else if (!exceeded) {
      chunks.push(buffer);
    }
  }
  if (exceeded) {
    throw new ClientSafeError(413, "upload_request_too_large", "The upload request must be 51 MB or smaller.");
  }
  return Buffer.concat(chunks, totalBytes);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  });
  response.end(JSON.stringify(body));
}

async function serveStatic(webRoot: string, requestPath: string, response: ServerResponse, headOnly: boolean): Promise<void> {
  let relative: string;
  try {
    relative = requestPath === "/" ? "index.html" : decodeURIComponent(requestPath.replace(/^\/+/, ""));
  } catch {
    throw new ClientSafeError(400, "bad_path", "Request path is malformed.");
  }
  const candidate = path.resolve(webRoot, relative);
  const root = path.resolve(webRoot);
  const filePath = candidate === root || candidate.startsWith(`${root}${path.sep}`) ? candidate : path.join(root, "index.html");
  let data: Buffer;
  let resolvedPath = filePath;
  try {
    data = await fs.readFile(filePath);
  } catch {
    resolvedPath = path.join(root, "index.html");
    data = await fs.readFile(resolvedPath);
  }
  response.writeHead(200, {
    "content-type": contentType(resolvedPath),
    "cache-control": resolvedPath.endsWith("index.html") ? "no-store" : "private, max-age=3600",
    ...securityHeaders(),
  });
  if (!headOnly) response.end(data);
  else response.end();
}

function contentType(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  if (filePath.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
  if (filePath.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

function sendError(response: ServerResponse, error: unknown, logger: Logger): void {
  const safe = serializeError(error);
  logger.error({ event: "http.error", code: safe.code, statusCode: safe.statusCode });
  sendJson(response, safe.statusCode, { error: safe });
}

function redirectToLogin(response: ServerResponse): void {
  response.writeHead(302, {
    location: "/auth/login",
    "cache-control": "no-store",
    ...securityHeaders(),
  });
  response.end();
}

function securityHeaders(): Record<string, string> {
  return {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  };
}

function isUnauthenticated(error: unknown): boolean {
  return error instanceof ClientSafeError && error.statusCode === 401;
}

function isApiOrAuthPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/") || pathname === "/auth" || pathname.startsWith("/auth/");
}

function serializeError(error: unknown): { statusCode: number; code: string; message: string } {
  if (error instanceof ClientSafeError) {
    return { statusCode: error.statusCode, code: error.code, message: error.message };
  }
  return {
    statusCode: 500,
    code: "internal_error",
    message: redactForClient(error instanceof Error ? error.message : "Internal server error."),
  };
}

function authCsrfFromRequest(_request: IncomingMessage): string | undefined {
  return csrfFromCookie(_request.headers.cookie);
}
