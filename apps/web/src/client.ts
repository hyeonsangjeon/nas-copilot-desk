import {
  AGENT_RUNTIME_OPTIONS,
  BYOK_ANTHROPIC_DEFAULT_MODELS,
  BYOK_OPENAI_DEFAULT_MODELS,
  CODEX_DEFAULT_MODELS,
  COPILOT_MODEL_OPTIONS,
  MLX_DEFAULT_MODELS,
  OLLAMA_DEFAULT_MODELS,
  classifyApprovalRisk,
  modelSupportsRuntime,
  type AgentRuntime,
  type ClaudeRuntimeStatus,
  type CopilotMode,
  type CopilotRuntimeStatus,
  type DeliveryStatus,
  type DeskEvent,
  type DeskPushSubscription,
  type ModelCatalogSnapshot,
  type PreviewServiceView,
  type RuntimeCenterSnapshot,
  type SessionModelOption,
  type SessionSettingsOptions,
} from "@nas-copilot-desk/core";
import { runtimeLabel } from "./runtimeUi.js";
import type { AgentRuntimeAvailability, AuthState, BootstrapPayload, CopilotPluginInventory, DeskClient, ProjectMemoryInventory, ProjectWorkspaceInspection, SessionActivityState, SessionEventPage, SessionSnapshot, UploadedWorkspaceFile, WorkspaceCheckpointInventory, WorkspaceCheckpointRestore, WorkspaceDirectory, WorkspaceDirectoryListing, WorkspaceProjectProvisionResult, WorkspaceReview } from "./types.js";

const viteEnv = import.meta.env ?? {};
const apiBase = viteEnv.VITE_DESK_API_BASE ?? "";
const mockSettingsOptions: SessionSettingsOptions = {
  defaults: { model: "claude-sonnet-4.5", reasoningEffort: "max", longContext: true, permissionMode: "ask" },
  models: COPILOT_MODEL_OPTIONS,
  reasoningEfforts: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "xhigh", label: "XHigh" },
    { id: "max", label: "Max" },
  ],
  permissionModes: [
    { id: "ask", label: "Ask approval" },
    { id: "yolo", label: "YOLO" },
  ],
  context: { defaultContextLabel: "Default context", longContextLabel: "Long context" },
};

export class DeskClientError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DeskClientError";
  }
}

export function createDeskClient(): DeskClient {
  if (import.meta.env.VITE_DESK_TRANSPORT === "mock") return createMockClient();
  return createHttpDeskClient();
}

export interface HttpDeskClientRuntime {
  WebSocket: typeof WebSocket;
  location: Pick<Location, "protocol" | "host">;
  setTimeout(callback: () => void, delay: number): number;
  clearTimeout(timer: number): void;
}

export function createHttpDeskClient(runtime?: HttpDeskClientRuntime): DeskClient {
  const socketRuntime = runtime ?? {
    WebSocket,
    location: window.location,
    setTimeout: (callback, delay) => window.setTimeout(callback, delay),
    clearTimeout: (timer) => window.clearTimeout(timer),
  };
  let csrfToken: string | undefined;
  const subscribeSocket = (
    query: string,
    onMessage: (message: unknown) => void,
    onState?: (state: "open" | "closed" | "error") => void,
  ): (() => void) => {
    const protocol = socketRuntime.location.protocol === "https:" ? "wss:" : "ws:";
    const base = apiBase || `${protocol}//${socketRuntime.location.host}`;
    const fallbackBase = `${protocol}//${socketRuntime.location.host}`;
    const wsBase = base.startsWith("http") ? base.replace(/^http/, "ws") : fallbackBase;
    const url = `${wsBase}/ws?${query}`;
    let stopped = false;
    let socket: WebSocket | undefined;
    let retryTimer: number | undefined;
    let attempt = 0;

    const clearRetry = () => {
      if (retryTimer !== undefined) {
        socketRuntime.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
    const connect = () => {
      if (stopped || socket) return;
      socket = new socketRuntime.WebSocket(url);
      if (viteEnv.VITE_DESK_TEST_WS_HOOK === "1") {
        (globalThis as { __deskTestSockets?: WebSocket[] }).__deskTestSockets ??= [];
        (globalThis as { __deskTestSockets?: WebSocket[] }).__deskTestSockets!.push(socket);
      }
      socket.addEventListener("open", () => {
        attempt = 0;
        onState?.("open");
      });
      socket.addEventListener("message", (message) => {
        onMessage(JSON.parse(String(message.data)));
      });
      socket.addEventListener("error", () => {
        onState?.("error");
      });
      socket.addEventListener("close", (event) => {
        socket = undefined;
        if (stopped) return;
        if (event.code === 1008) {
          stopped = true;
          onState?.("error");
          return;
        }
        onState?.("closed");
        clearRetry();
        const delay = Math.min(5_000, 250 * 2 ** Math.min(attempt, 5));
        attempt += 1;
        retryTimer = socketRuntime.setTimeout(() => {
          retryTimer = undefined;
          connect();
        }, delay);
      });
    };

    connect();
    return () => {
      stopped = true;
      clearRetry();
      const active = socket;
      socket = undefined;
      if (active && active.readyState !== WebSocket.CLOSED && active.readyState !== WebSocket.CLOSING) {
        active.close();
      }
    };
  };
  return {
    async me() {
      const state = await getJson<AuthState>("/auth/me");
      csrfToken = state.csrfToken;
      return state;
    },
    async bootstrap() {
      return getJson<BootstrapPayload>("/api/bootstrap");
    },
    async listDirectories(path) {
      return getJson<WorkspaceDirectoryListing>(`/api/directories?path=${encodeURIComponent(path)}`);
    },
    async provisionProject(input) {
      return postJson<WorkspaceProjectProvisionResult>("/api/projects", input, csrfToken);
    },
    async inspectWorkspace(path) {
      return getJson<ProjectWorkspaceInspection>(`/api/workspace/inspect?path=${encodeURIComponent(path)}`);
    },
    async reviewWorkspace(path) {
      return getJson<WorkspaceReview>(`/api/workspace/review?path=${encodeURIComponent(path)}`);
    },
    async uploadFiles(projectRoot, files) {
      const form = new FormData();
      form.append("projectRoot", projectRoot);
      for (const file of files) form.append("files", file, file.name);
      const response = await fetch(`${apiBase}/api/uploads`, {
        method: "POST",
        headers: csrfToken ? { "x-csrf-token": csrfToken } : undefined,
        body: form,
      });
      if (!response.ok) throw await responseError(response);
      const payload = await response.json() as { files: UploadedWorkspaceFile[] };
      return payload.files;
    },
    async listPlugins() {
      return getJson<CopilotPluginInventory>("/api/plugins");
    },
    async installPlugin(source) {
      return postJson<CopilotPluginInventory>("/api/plugins/install", { source }, csrfToken);
    },
    async updatePlugin(name) {
      return postJson<CopilotPluginInventory>("/api/plugins/update", name ? { name } : {}, csrfToken);
    },
    async uninstallPlugin(name) {
      return postJson<CopilotPluginInventory>("/api/plugins/uninstall", { name }, csrfToken);
    },
    async getCopilotRuntime(refresh = false) {
      return getJson<CopilotRuntimeStatus>(`/api/copilot/runtime${refresh ? "?refresh=1" : ""}`);
    },
    async getModelCatalog(refresh = false) {
      return getJson<ModelCatalogSnapshot>(`/api/models${refresh ? "?refresh=1" : ""}`);
    },
    async getRuntimes(refresh = false) {
      return getJson<{ runtimes: AgentRuntimeAvailability[]; refreshedAt: string }>(`/api/runtimes${refresh ? "?refresh=1" : ""}`);
    },
    async updateCopilotRuntime() {
      return postJson<CopilotRuntimeStatus>("/api/copilot/runtime/update", {}, csrfToken);
    },
    async getClaudeRuntime(refresh = false) {
      return getJson<ClaudeRuntimeStatus>(`/api/claude/runtime${refresh ? "?refresh=1" : ""}`);
    },
    async listProjectMemory(sessionId) {
      return getJson<ProjectMemoryInventory>(`/api/sessions/${sessionId}/project-memory`);
    },
    async addProjectMemory(sessionId, text) {
      return postJson<ProjectMemoryInventory>(`/api/sessions/${sessionId}/project-memory`, { text }, csrfToken);
    },
    async deleteProjectMemory(sessionId, memoryId) {
      return deleteJsonResponse<ProjectMemoryInventory>(`/api/sessions/${sessionId}/project-memory/${memoryId}`, csrfToken);
    },
    async listCheckpoints(sessionId) {
      return getJson<WorkspaceCheckpointInventory>(`/api/sessions/${sessionId}/checkpoints`);
    },
    async createCheckpoint(sessionId, label) {
      return postJson<WorkspaceCheckpointInventory>(`/api/sessions/${sessionId}/checkpoints`, { label }, csrfToken);
    },
    async restoreCheckpoint(sessionId, checkpointId) {
      return postJson<WorkspaceCheckpointRestore>(`/api/sessions/${sessionId}/checkpoints/${checkpointId}/restore`, {}, csrfToken);
    },
    async deleteCheckpoint(sessionId, checkpointId) {
      return deleteJsonResponse<WorkspaceCheckpointInventory>(`/api/sessions/${sessionId}/checkpoints/${checkpointId}`, csrfToken);
    },
    async createSession(projectRoot, settings, mode, workspaceStrategy, runtime) {
      return postJson<SessionSnapshot>("/api/sessions", { projectRoot, settings, mode, workspaceStrategy, runtime }, csrfToken);
    },
    async handoffSession(sessionId, runtime) {
      return postJson<SessionSnapshot>(`/api/sessions/${sessionId}/handoff`, { runtime }, csrfToken);
    },
    async listSessionEvents(sessionId, beforeSeq, limit) {
      const search = new URLSearchParams();
      if (beforeSeq !== undefined) search.set("before", String(beforeSeq));
      if (limit !== undefined) search.set("limit", String(limit));
      const suffix = search.size > 0 ? `?${search}` : "";
      return getJson<SessionEventPage>(`/api/sessions/${sessionId}/events${suffix}`);
    },
    async getRuntimeCenter(sessionId) {
      return getJson<RuntimeCenterSnapshot>(`/api/sessions/${sessionId}/runtime`);
    },
    async createPreview(sessionId, port, label) {
      return postJson<PreviewServiceView>(`/api/sessions/${sessionId}/previews`, { port, label }, csrfToken);
    },
    async deletePreview(sessionId, previewId) {
      await deleteJson(`/api/sessions/${sessionId}/previews/${previewId}`, csrfToken);
    },
    async subscribePush(subscription) {
      await postJson("/api/push/subscriptions", { subscription }, csrfToken);
    },
    async unsubscribePush(endpoint) {
      await deleteJson("/api/push/subscriptions", csrfToken, { endpoint });
    },
    async getDeliveryStatus(sessionId) {
      return getJson<DeliveryStatus>(`/api/sessions/${sessionId}/delivery`);
    },
    async commitDelivery(sessionId, message) {
      return postJson<DeliveryStatus>(`/api/sessions/${sessionId}/delivery/commit`, { message }, csrfToken);
    },
    async pushDelivery(sessionId) {
      return postJson<DeliveryStatus>(`/api/sessions/${sessionId}/delivery/push`, {}, csrfToken);
    },
    async createDeliveryPullRequest(sessionId, input) {
      return postJson<DeliveryStatus>(`/api/sessions/${sessionId}/delivery/pull-request`, input, csrfToken);
    },
    async mergeDelivery(sessionId, input) {
      return postJson<DeliveryStatus>(`/api/sessions/${sessionId}/delivery/merge`, input, csrfToken);
    },
    async prompt(sessionId, text, mode) {
      return postJson<SessionSnapshot>(`/api/sessions/${sessionId}/prompt`, { text, mode }, csrfToken);
    },
    async compactSession(sessionId, focus) {
      return postJson<SessionSnapshot>(`/api/sessions/${sessionId}/compact`, { focus }, csrfToken);
    },
    async managePromptQueue(sessionId, queueId, action) {
      return postJson<SessionSnapshot>(`/api/sessions/${sessionId}/queue/${queueId}`, { action }, csrfToken);
    },
    async resolveApproval(sessionId, approvalId, optionId) {
      await postJson(`/api/sessions/${sessionId}/approvals/${approvalId}`, { optionId }, csrfToken);
    },
    async cancel(sessionId) {
      await postJson(`/api/sessions/${sessionId}/cancel`, {}, csrfToken);
    },
    async stopSession(sessionId) {
      return postJson<SessionSnapshot>(`/api/sessions/${sessionId}/stop`, {}, csrfToken);
    },
    async cleanupWorktree(sessionId, force) {
      return postJson<SessionSnapshot>(`/api/sessions/${sessionId}/worktree/cleanup`, { force: force === true }, csrfToken);
    },
    async updateSessionModel(sessionId, model) {
      return patchJson<SessionSnapshot>(`/api/sessions/${sessionId}/model`, { model }, csrfToken);
    },
    async updateSessionMetadata(sessionId, metadata) {
      return patchJson<SessionSnapshot>(`/api/sessions/${sessionId}`, metadata, csrfToken);
    },
    async disposeSession(sessionId) {
      await deleteJson(`/api/sessions/${sessionId}`, csrfToken);
    },
    async logout() {
      await postJson("/auth/logout", {}, csrfToken);
      csrfToken = undefined;
    },
    setCsrfToken(token) {
      csrfToken = token;
    },
    subscribe(sessionId, onEvent, onState) {
      return subscribeSocket(`sessionId=${encodeURIComponent(sessionId)}`, (message) => {
        const parsed = message as { event?: DeskEvent };
        if (parsed.event) onEvent(parsed.event);
      }, onState);
    },
    subscribeSessions(onActivity, onState) {
      return subscribeSocket("scope=sessions", (message) => {
        const parsed = message as { state?: SessionActivityState };
        if (parsed.state) onActivity(parsed.state);
      }, onState);
    },
  };
}

export function createMockClient(): DeskClient {
  const workspaceRoot = "/workspaces";
  const defaultProjectRoot = `${workspaceRoot}/acme-api`;
  const mockProjects: WorkspaceDirectory[] = [
    { name: "acme-api", path: defaultProjectRoot, git: true },
    { name: "acme-web", path: `${workspaceRoot}/acme-web`, git: true },
    { name: "infra-scripts", path: `${workspaceRoot}/infra-scripts`, git: false },
    { name: "nas-copilot-desk", path: `${workspaceRoot}/nas-copilot-desk`, git: true },
  ];
  const mockAgentRuntimes = buildMockAgentRuntimes();
  let seq = 0;
  let nextSessionId = 1;
  const failActionStatus = Number(viteEnv.VITE_DESK_FAIL_ACTION_STATUS ?? 0);
  const maybeFailAction = () => {
    if (failActionStatus === 401 || failActionStatus === 403) throw clientError(failActionStatus);
  };
  const sessions: SessionSnapshot[] = [];
  const previews: PreviewServiceView[] = [];
  const createMockSession = (
    projectRoot = defaultProjectRoot,
    settings = mockSettingsOptions.defaults,
    mode: CopilotMode = "ask",
    workspaceStrategy: "direct" | "worktree" = "worktree",
    runtime: AgentRuntime = "copilot",
  ): SessionSnapshot => {
    const sessionId = `mock-session-${nextSessionId++}`;
    const branchSlug = sessionId === "mock-session-1" ? "fix-auth-guard" : `mock-${sessionId}`;
    const workingRoot = workspaceStrategy === "worktree"
      ? `${projectRoot}/.desk-worktrees/${branchSlug}`
      : projectRoot;
    return {
      sessionId,
      pinned: false,
      projectRoot: workingRoot,
      workspace: workspaceStrategy === "worktree"
        ? {
            strategy: "worktree",
            sourceRoot: projectRoot,
            workingRoot,
            managed: true,
            repositoryRoot: projectRoot,
            worktreeRoot: workingRoot,
            branch: `desk/${branchSlug}`,
            baseBranch: "main",
            baseCommit: "33cfc7a",
            createdAt: new Date().toISOString(),
          }
        : { strategy: "direct", sourceRoot: projectRoot, workingRoot: projectRoot, managed: false },
      status: "stopped",
      events: [],
      settings,
      mode,
      runtime,
      runtimeSessionIds: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      promptQueue: [],
      runnerActive: false,
      promptActive: false,
      memory: {
        turnCount: 0,
        retainedTurns: 0,
        recentFileCount: 0,
        compactionCount: 0,
        nativeAutoCompact: { enabled: true, startsAtPercent: 80, pausesAtPercent: 95 },
      },
    };
  };
  sessions.push(createMockSession());
  const subscribers = new Map<string, Set<(event: DeskEvent) => void>>();
  const activitySubscribers = new Set<(state: SessionActivityState) => void>();
  const mockPlugins: CopilotPluginInventory = {
    plugins: [],
    skills: [{ name: "customize-cloud-agent", description: "Configure a coding agent environment.", source: "builtin", enabled: true }],
    mcpServers: [],
    output: "No plugins installed.",
    refreshedAt: new Date().toISOString(),
  };
  const mockProjectMemory = new Map<string, ProjectMemoryInventory["entries"]>();
  const mockCheckpoints = new Map<string, WorkspaceCheckpointInventory["checkpoints"]>();
  const findSession = (sessionId: string): SessionSnapshot => {
    const target = sessions.find((item) => item.sessionId === sessionId);
    if (!target) throw new DeskClientError(404, "Session not found.");
    return target;
  };
  const notifyActivity = () => {
    const state = mockActivityState(sessions);
    for (const subscriber of activitySubscribers) subscriber(state);
  };
  const emit = (session: SessionSnapshot, type: string, payload: unknown) => {
    seq += 1;
    const event: DeskEvent = {
      seq,
      sessionId: session.sessionId,
      emittedAt: new Date().toISOString(),
      type,
      payload,
    };
    session.events.push(event);
    if (type === "timeline.user_message") session.latestAgentMessage = undefined;
    if (type === "timeline.agent_text_delta") {
      session.latestAgentMessage = `${session.latestAgentMessage ?? ""}${String((payload as { text?: string }).text ?? "")}`.slice(-2_400);
    }
    session.updatedAt = event.emittedAt;
    session.status =
      type === "session.status" && typeof payload === "object" && payload && "status" in payload
        ? (payload.status as SessionSnapshot["status"])
        : session.status;
    for (const subscriber of subscribers.get(session.sessionId) ?? []) subscriber(event);
    notifyActivity();
  };
  const assertCanStart = (target: SessionSnapshot) => {
    if (target.runnerActive) return;
    const conflict = sessions.find((item) => item.sessionId !== target.sessionId
      && item.runnerActive
      && mockPathsMatch(item.projectRoot, target.projectRoot));
    if (conflict) throw new DeskClientError(409, "This exact working directory already has a live agent session.");
    if (sessions.filter((item) => item.runnerActive).length >= 3) {
      throw new DeskClientError(409, "All 3 concurrent session slots are in use.");
    }
  };

  return {
    async me() {
      return {
        user: { githubId: 0, githubLogin: "local-dev", tailscaleLogin: "local-dev" },
        authMode: "local-dev",
        csrfToken: "local-dev-csrf",
      };
    },
    async bootstrap() {
      return {
        mode: "mock",
        authMode: "local-dev",
        user: { githubId: 0, githubLogin: "local-dev", tailscaleLogin: "local-dev" },
        settingsOptions: mockSettingsOptions,
        modelCatalog: {
          models: structuredClone(mockSettingsOptions.models),
          source: "github-copilot",
          refreshedAt: new Date().toISOString(),
          stale: false,
        },
        agentRuntimes: structuredClone(mockAgentRuntimes),
        projectRoots: [workspaceRoot],
        projects: mockProjects,
        sessions: sessions.map(cloneSession),
        maxConcurrentSessions: 3,
        worktreesEnabled: true,
        previewEnabled: true,
        previewOrigin: "http://127.0.0.1:4174",
        pushEnabled: false,
        alwaysApproveGitPush: true,
      };
    },
    async listDirectories(directoryPath) {
      return mockDirectoryListing(directoryPath, workspaceRoot, mockProjects);
    },
    async provisionProject(input) {
      const repositoryName = input.repository?.trim().split(/[/:]/).at(-1)?.replace(/\.git$/, "");
      const name = input.name?.trim() || repositoryName;
      if (!name) throw new DeskClientError(400, "Project folder name is required.");
      if (mockProjects.some((project) => project.name === name)) {
        throw new DeskClientError(409, "A project folder with this name already exists.");
      }
      const project: WorkspaceDirectory = {
        name,
        path: `${input.root.replace(/\/+$/, "")}/${name}`,
        git: input.kind === "clone",
      };
      mockProjects.push(project);
      mockProjects.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }));
      return { project, projects: [...mockProjects] };
    },
    async inspectWorkspace(candidate) {
      const project = mockProjects.find((item) => candidate === item.path);
      const isGit = project?.git ?? false;
      return {
        sourceRoot: candidate,
        isGit,
        repositoryRoot: isGit ? candidate : undefined,
        branch: isGit ? "main" : undefined,
        head: isGit ? "33cfc7a" : undefined,
        dirty: false,
        recommendedStrategy: isGit ? "worktree" : "direct",
      };
    },
    async reviewWorkspace(candidate) {
      const project = mockProjects.find((item) => candidate === item.path);
      const isGit = project?.git ?? true;
      return {
        requestedPath: candidate,
        repositoryRoot: isGit ? candidate : undefined,
        isGit,
        branch: isGit ? "desk/fix-auth-guard" : undefined,
        head: isGit ? "33cfc7a" : undefined,
        clean: !isGit,
        files: isGit ? [
          { path: "apps/web/src/App.tsx", status: "modified", staged: false, unstaged: true, additions: 34, deletions: 8 },
          { path: "apps/web/src/mobileState.ts", status: "untracked", staged: false, unstaged: true, additions: 92, deletions: 0 },
        ] : [],
        diff: isGit ? "diff --git a/apps/web/src/App.tsx b/apps/web/src/App.tsx\n--- a/apps/web/src/App.tsx\n+++ b/apps/web/src/App.tsx\n@@ -10,3 +10,4 @@\n import { App } from './App';\n+import { MobileCommandCenter } from './MobileCommandCenter';" : "",
        diffTruncated: false,
        refreshedAt: new Date().toISOString(),
      };
    },
    async uploadFiles(projectRoot, files) {
      maybeFailAction();
      return files.map((file) => ({
        name: file.name,
        path: `${projectRoot}/${file.name}`,
        relativePath: file.name,
        size: file.size,
        type: file.type || "application/octet-stream",
      }));
    },
    async listPlugins() {
      return structuredClone(mockPlugins);
    },
    async installPlugin(source) {
      const name = source.split(/[/:]/).filter(Boolean).at(-1)?.replace(/\.git$/, "") ?? source;
      mockPlugins.plugins.push({ name, detail: `${name}  installed` });
      mockPlugins.output = mockPlugins.plugins.map((plugin) => plugin.detail).join("\n");
      mockPlugins.refreshedAt = new Date().toISOString();
      return structuredClone(mockPlugins);
    },
    async updatePlugin() {
      mockPlugins.refreshedAt = new Date().toISOString();
      return structuredClone(mockPlugins);
    },
    async uninstallPlugin(name) {
      mockPlugins.plugins = mockPlugins.plugins.filter((plugin) => plugin.name !== name);
      mockPlugins.output = mockPlugins.plugins.length ? mockPlugins.plugins.map((plugin) => plugin.detail).join("\n") : "No plugins installed.";
      mockPlugins.refreshedAt = new Date().toISOString();
      return structuredClone(mockPlugins);
    },
    async getCopilotRuntime() {
      return {
        currentVersion: "1.0.75",
        latestVersion: "1.0.75",
        updateAvailable: false,
        channel: "stable",
        checkedAt: new Date().toISOString(),
      };
    },
    async getModelCatalog() {
      return {
        models: structuredClone(mockSettingsOptions.models),
        source: "github-copilot",
        refreshedAt: new Date().toISOString(),
        stale: false,
      };
    },
    async getRuntimes() {
      return {
        runtimes: structuredClone(mockAgentRuntimes),
        refreshedAt: new Date().toISOString(),
      };
    },
    async updateCopilotRuntime() {
      return {
        currentVersion: "1.0.75",
        latestVersion: "1.0.75",
        updateAvailable: false,
        channel: "stable",
        checkedAt: new Date().toISOString(),
      };
    },
    async getClaudeRuntime() {
      return {
        installed: true,
        authenticated: true,
        currentVersion: "1.0.32",
        authMethod: "claude-login",
        subscriptionType: "pro",
        accountLabel: "Anthropic Official",
        availableModels: COPILOT_MODEL_OPTIONS.filter((model) => model.runtimes.includes("claude")).length,
        checkedAt: new Date().toISOString(),
      };
    },
    async listProjectMemory(sessionId) {
      const target = findSession(sessionId);
      return { entries: structuredClone(mockProjectMemory.get(target.workspace.sourceRoot) ?? []) };
    },
    async addProjectMemory(sessionId, text) {
      const target = findSession(sessionId);
      const projectRoot = target.workspace.sourceRoot;
      const now = new Date().toISOString();
      const entries = [{ memoryId: `mock-memory-${Date.now()}`, projectRoot, text, createdAt: now, updatedAt: now }, ...(mockProjectMemory.get(projectRoot) ?? [])];
      mockProjectMemory.set(projectRoot, entries);
      return { entries: structuredClone(entries) };
    },
    async deleteProjectMemory(sessionId, memoryId) {
      const target = findSession(sessionId);
      const projectRoot = target.workspace.sourceRoot;
      const entries = (mockProjectMemory.get(projectRoot) ?? []).filter((entry) => entry.memoryId !== memoryId);
      mockProjectMemory.set(projectRoot, entries);
      return { entries: structuredClone(entries) };
    },
    async listCheckpoints(sessionId) {
      findSession(sessionId);
      return { checkpoints: structuredClone(mockCheckpoints.get(sessionId) ?? []) };
    },
    async createCheckpoint(sessionId, label) {
      findSession(sessionId);
      const now = new Date().toISOString();
      const checkpoint = {
        checkpointId: `00000000-0000-4000-8000-${String(Date.now()).slice(-12)}`,
        sessionId,
        commit: "33cfc7a",
        label: label?.trim() || "Manual checkpoint",
        createdAt: now,
        automatic: false,
        changedFiles: 2,
      };
      const checkpoints = [checkpoint, ...(mockCheckpoints.get(sessionId) ?? [])];
      mockCheckpoints.set(sessionId, checkpoints);
      return { checkpoints: structuredClone(checkpoints) };
    },
    async restoreCheckpoint(sessionId, checkpointId) {
      const checkpoints = mockCheckpoints.get(sessionId) ?? [];
      const restored = checkpoints.find((entry) => entry.checkpointId === checkpointId);
      if (!restored) throw new DeskClientError(404, "Checkpoint was not found.");
      const safetyCheckpoint = {
        ...restored,
        checkpointId: "00000000-0000-4000-8000-000000000001",
        label: `Before restoring ${restored.label}`,
        automatic: true,
        createdAt: new Date().toISOString(),
      };
      const next = [safetyCheckpoint, ...checkpoints];
      mockCheckpoints.set(sessionId, next);
      return { restored, safetyCheckpoint, checkpoints: structuredClone(next) };
    },
    async deleteCheckpoint(sessionId, checkpointId) {
      const checkpoints = (mockCheckpoints.get(sessionId) ?? []).filter((entry) => entry.checkpointId !== checkpointId);
      mockCheckpoints.set(sessionId, checkpoints);
      return { checkpoints: structuredClone(checkpoints) };
    },
    async createSession(projectRoot, settings, mode, workspaceStrategy, runtime) {
      maybeFailAction();
      const created = createMockSession(
        projectRoot,
        settings,
        mode,
        workspaceStrategy === "worktree" ? "worktree" : "direct",
        runtime ?? "copilot",
      );
      sessions.unshift(created);
      emit(created, "session.status", { status: "starting" });
      return cloneSession(created);
    },
    async handoffSession(sessionId, runtime) {
      maybeFailAction();
      const target = findSession(sessionId);
      if (target.promptActive || target.promptQueue.length > 0) {
        throw new DeskClientError(409, "Wait for the current turn and queued messages before changing agents.");
      }
      const previous = target.runtime;
      target.runnerActive = false;
      if (!modelSupportsRuntime(target.settings.model, runtime)) {
        const targetLabel = runtimeLabel(runtime, mockAgentRuntimes);
        throw new DeskClientError(400, `Choose a model compatible with ${targetLabel} before handing off this session.`);
      }
      target.runtime = runtime;
      target.resumeNote = target.memory.turnCount > 0
        ? `${runtimeLabel(runtime, mockAgentRuntimes)} will continue with this session's recent conversation, plan, files, and project memory.`
        : undefined;
      emit(target, "session.runtime_changed", { from: previous, to: runtime, contextTransfer: "bounded_memory" });
      emit(target, "session.status", { status: "stopped", reason: "runtime_handoff_ready" });
      return cloneSession(target);
    },
    async listSessionEvents(sessionId, beforeSeq, limit = 250) {
      const events = findSession(sessionId).events.filter((event) => beforeSeq === undefined || event.seq < beforeSeq);
      return { events: events.slice(-limit), hasMore: events.length > limit };
    },
    async getRuntimeCenter(sessionId) {
      findSession(sessionId);
      return {
        previewEnabled: true,
        previewOrigin: "http://127.0.0.1:4174",
        services: previews.filter((preview) => preview.sessionId === sessionId),
        ports: [
          { port: 3000, online: false },
          { port: 5173, online: true, responseMs: 18, statusCode: 200 },
          { port: 8080, online: false },
        ],
        artifacts: [{
          relativePath: "playwright-report/index.html",
          name: "index.html",
          size: 12_480,
          modifiedAt: new Date().toISOString(),
          kind: "report" as const,
          previewable: true,
          openUrl: "http://127.0.0.1:4174/artifact/mock/playwright-report/index.html",
        }],
        refreshedAt: new Date().toISOString(),
      };
    },
    async createPreview(sessionId, port, label) {
      findSession(sessionId);
      const existing = previews.find((preview) => preview.sessionId === sessionId && preview.port === port);
      const preview = existing ?? {
        previewId: `mock-preview-${Date.now()}`,
        sessionId,
        port,
        label: label?.trim() || `Port ${port}`,
        online: true,
        responseMs: 18,
        createdAt: new Date().toISOString(),
        lastCheckedAt: new Date().toISOString(),
        openUrl: `http://127.0.0.1:4174/preview/mock-${port}/`,
      };
      if (!existing) previews.push(preview);
      return { ...preview };
    },
    async deletePreview(sessionId, previewId) {
      const index = previews.findIndex((preview) => preview.sessionId === sessionId && preview.previewId === previewId);
      if (index >= 0) previews.splice(index, 1);
    },
    async subscribePush(_subscription: DeskPushSubscription) {},
    async unsubscribePush(_endpoint: string) {},
    async getDeliveryStatus(sessionId) {
      return mockDeliveryStatus(findSession(sessionId));
    },
    async commitDelivery(sessionId, _message) {
      return { ...mockDeliveryStatus(findSession(sessionId)), dirtyFiles: 0, ahead: 1 };
    },
    async pushDelivery(sessionId) {
      return { ...mockDeliveryStatus(findSession(sessionId)), dirtyFiles: 0, ahead: 0, pushed: true };
    },
    async createDeliveryPullRequest(sessionId, _input) {
      return mockDeliveryStatus(findSession(sessionId), true);
    },
    async mergeDelivery(sessionId, _input) {
      const status = mockDeliveryStatus(findSession(sessionId), true);
      return status.pullRequest ? { ...status, pullRequest: { ...status.pullRequest, state: "MERGED" } } : status;
    },
    async prompt(sessionId, text, mode) {
      maybeFailAction();
      const target = findSession(sessionId);
      if (target.promptActive) {
        const queued = {
          queueId: `mock-queue-${seq + 1}`,
          text,
          mode,
          createdAt: new Date().toISOString(),
        };
        target.promptQueue.push(queued);
        emit(target, "queue.prompt_added", queued);
        return cloneSession(target);
      }
      assertCanStart(target);
      target.runnerActive = true;
      target.promptActive = true;
      target.mode = mode;
      target.memory = {
        ...target.memory,
        turnCount: target.memory.turnCount + 1,
        retainedTurns: Math.min(8, target.memory.retainedTurns + 1),
      };
      emit(target, "memory.updated", target.memory);
      emit(target, "timeline.user_message", { text, mode });
      emit(target, "session.status", { status: "streaming" });
      const activeLabel = runtimeLabel(target.runtime, mockAgentRuntimes);
      const isFirewallPushDemo = /\b(?:approve|push|deploy|fix)\b/i.test(text);
      emit(target, "timeline.agent_text_delta", {
        text: isFirewallPushDemo
          ? `${activeLabel} inspected the isolated worktree, verified the auth guard fix, `
          : `Mock ${activeLabel} is reading the worktree `,
        messageId: "mock-web-message",
      });
      emit(target, "timeline.agent_text_delta", {
        text: isFirewallPushDemo
          ? "and prepared to run tests and push `desk/fix-auth-guard`.\n"
          : "and preparing a supervised action.\n",
        messageId: "mock-web-message",
      });
      emit(target, "tool.started", { toolCallId: "mock-list", title: "list_files", kind: "read", status: "completed", path: "src/auth" });
      emit(target, "tool.output_delta", { toolCallId: "mock-list", text: "src/auth/guard.ts\nsrc/auth/guard.test.ts" });
      emit(target, "tool.completed", { toolCallId: "mock-list", title: "list_files", status: "completed" });
      emit(target, "files.changed", { files: [{ path: "src/auth/guard.ts", status: "modified" }] });
      if (isFirewallPushDemo) {
        emit(target, "session.status", { status: "waiting_for_approval" });
        const approvalId = `mock-approval-${seq + 1}`;
        const title = "Push verified branch to origin";
        const command = "npm test && git push origin desk/fix-auth-guard";
        const cwd = target.workspace.strategy === "worktree"
          ? target.projectRoot
          : `${target.workspace.sourceRoot}/.desk-worktrees/fix-auth-guard`;
        const assessment = classifyApprovalRisk({ title, command });
        target.pendingApproval = {
          approvalId,
          title,
          command,
          cwd,
          risk: assessment.summary,
          riskLevel: assessment.level,
          riskCategory: assessment.category,
          riskLabel: assessment.label,
          isGitPush: assessment.isGitPush,
          options: [
            { optionId: "allow", name: "Approve once", kind: "allow_once" },
            { optionId: "reject", name: "Deny & block", kind: "reject_once" },
          ],
        };
        emit(target, "approval.requested", target.pendingApproval);
      } else if (target.settings.permissionMode === "yolo") {
        emit(target, "approval.resolved", { approvalId: "mock-yolo", status: "approved" });
        emit(target, "timeline.agent_text_delta", { text: "YOLO mode approved the deterministic mock action.\n", messageId: "mock-web-message" });
        emit(target, "timeline.agent_text_done", { stopReason: "end_turn" });
        target.promptActive = false;
        emit(target, "session.status", { status: "completed", reason: "end_turn" });
      } else {
        emit(target, "session.status", { status: "waiting_for_approval" });
        const approvalId = `mock-approval-${seq + 1}`;
        const title = "Run workspace test suite";
        const command = "npm test";
        const assessment = classifyApprovalRisk({ title, command });
        target.pendingApproval = {
          approvalId,
          title,
          command,
          cwd: target.projectRoot,
          risk: assessment.summary,
          riskLevel: assessment.level,
          riskCategory: assessment.category,
          riskLabel: assessment.label,
          isGitPush: assessment.isGitPush,
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "reject", name: "Reject once", kind: "reject_once" },
          ],
        };
        emit(target, "approval.requested", target.pendingApproval);
      }
      return cloneSession(target);
    },
    async compactSession(sessionId, focus) {
      maybeFailAction();
      const target = findSession(sessionId);
      assertCanStart(target);
      target.runnerActive = true;
      target.promptActive = true;
      emit(target, "memory.compaction_started", { focus });
      emit(target, "session.status", { status: "streaming" });
      target.memory = {
        ...target.memory,
        compactionCount: target.memory.compactionCount + 1,
        lastCompactedAt: new Date().toISOString(),
      };
      emit(target, "memory.compacted", {
        compactionCount: target.memory.compactionCount,
        compactedAt: target.memory.lastCompactedAt,
      });
      emit(target, "memory.updated", target.memory);
      target.promptActive = false;
      emit(target, "session.status", { status: "completed", reason: "end_turn" });
      return cloneSession(target);
    },
    async managePromptQueue(sessionId, queueId, action) {
      maybeFailAction();
      const target = findSession(sessionId);
      const index = target.promptQueue.findIndex((item) => item.queueId === queueId);
      if (index < 0) throw new DeskClientError(404, "Queued message was not found.");
      if (action === "remove") {
        target.promptQueue.splice(index, 1);
        emit(target, "queue.prompt_changed", { queueId, action: "removed" });
        return cloneSession(target);
      }
      const [selected] = target.promptQueue.splice(index, 1);
      target.promptQueue.unshift(selected);
      emit(target, "queue.prompt_changed", { queueId, action: action === "steer" ? "steering" : "prioritized" });
      return cloneSession(target);
    },
    async resolveApproval(sessionId, approvalId, optionId) {
      maybeFailAction();
      const target = findSession(sessionId);
      const pending = target.pendingApproval;
      const option = pending?.options?.find((item) => item.optionId === optionId);
      if (!option) throw new DeskClientError(400, "Selected approval option is not available.");
      const denied = option.kind === "reject" || option.kind.startsWith("reject_");
      const wasGitPush = Boolean(pending?.isGitPush);
      target.pendingApproval = undefined;
      emit(target, "approval.resolved", { approvalId, status: denied ? "denied" : "approved" });
      emit(target, "session.status", { status: "streaming" });
      emit(target, "timeline.agent_text_delta", {
        text: denied
          ? wasGitPush
            ? "Blocked by the pre-execution approval firewall. No remote git push occurred.\n"
            : "Denied. The mock turn stopped safely.\n"
          : wasGitPush
            ? "Approved. Tests passed and `desk/fix-auth-guard` pushed cleanly from the isolated worktree.\n"
            : "Approved. The mock turn can continue.\n",
        messageId: "mock-web-message",
      });
      emit(target, "timeline.agent_text_done", { stopReason: "end_turn" });
      target.promptActive = false;
      emit(target, "session.status", { status: "completed", reason: "end_turn" });
    },
    async cancel(sessionId) {
      maybeFailAction();
      const target = findSession(sessionId);
      target.runnerActive = false;
      target.promptActive = false;
      if (target.pendingApproval) {
        emit(target, "approval.resolved", { approvalId: target.pendingApproval.approvalId, status: "cancelled" });
      }
      target.pendingApproval = undefined;
      emit(target, "session.status", { status: "stopped", reason: "cancelled" });
    },
    async stopSession(sessionId) {
      maybeFailAction();
      const target = findSession(sessionId);
      target.runnerActive = false;
      target.promptActive = false;
      if (target.pendingApproval) {
        emit(target, "approval.resolved", { approvalId: target.pendingApproval.approvalId, status: "cancelled" });
      }
      target.pendingApproval = undefined;
      emit(target, "session.status", { status: "stopped", reason: "user_stopped" });
      return cloneSession(target);
    },
    async cleanupWorktree(sessionId, force) {
      const target = findSession(sessionId);
      if (target.workspace.strategy !== "worktree") throw new DeskClientError(409, "This session does not own a worktree.");
      if (!force && target.events.some((event) => event.type === "files.changed")) {
        throw new DeskClientError(409, "Review or ship changes before removing this worktree.");
      }
      target.workspace = { ...target.workspace, removedAt: new Date().toISOString() };
      emit(target, "workspace.removed", { branch: target.workspace.branch, branchPreserved: true });
      return cloneSession(target);
    },
    async updateSessionModel(sessionId, model) {
      maybeFailAction();
      const target = findSession(sessionId);
      target.settings = { ...target.settings, model };
      target.updatedAt = new Date().toISOString();
      notifyActivity();
      return cloneSession(target);
    },
    async updateSessionMetadata(sessionId, metadata) {
      maybeFailAction();
      const target = findSession(sessionId);
      if (Object.prototype.hasOwnProperty.call(metadata, "name")) {
        target.name = metadata.name?.trim() || undefined;
      }
      if (typeof metadata.pinned === "boolean") target.pinned = metadata.pinned;
      notifyActivity();
      return cloneSession(target);
    },
    async disposeSession(sessionId) {
      maybeFailAction();
      const index = sessions.findIndex((item) => item.sessionId === sessionId);
      if (index >= 0) sessions.splice(index, 1);
      subscribers.delete(sessionId);
      notifyActivity();
    },
    async logout() {},
    setCsrfToken() {},
    subscribe(sessionId, onEvent, onState) {
      const target = findSession(sessionId);
      const sessionSubscribers = subscribers.get(sessionId) ?? new Set<(event: DeskEvent) => void>();
      sessionSubscribers.add(onEvent);
      subscribers.set(sessionId, sessionSubscribers);
      queueMicrotask(() => {
        onState?.("open");
        for (const event of target.events) onEvent(event);
      });
      return () => sessionSubscribers.delete(onEvent);
    },
    subscribeSessions(onActivity, onState) {
      activitySubscribers.add(onActivity);
      queueMicrotask(() => {
        onState?.("open");
        onActivity(mockActivityState(sessions));
      });
      return () => activitySubscribers.delete(onActivity);
    },
  };
}

function buildMockAgentRuntimes(): AgentRuntimeAvailability[] {
  const claudeModels: SessionModelOption[] = COPILOT_MODEL_OPTIONS.filter((model) => model.runtimes.includes("claude"));
  const metaById: Record<AgentRuntime, Pick<AgentRuntimeAvailability, "available" | "authenticated" | "version" | "detail" | "endpointLabel" | "models">> = {
    copilot: {
      available: true,
      authenticated: true,
      version: "1.0.75",
      detail: "Official ACP stdio · v1.0.75",
      models: COPILOT_MODEL_OPTIONS,
    },
    claude: {
      available: true,
      authenticated: true,
      version: "1.0.32",
      detail: "Anthropic Official · claude-login",
      models: claudeModels,
    },
    codex: {
      available: true,
      authenticated: true,
      version: "0.18.0",
      detail: "OpenAI Official · codex-login",
      models: CODEX_DEFAULT_MODELS,
    },
    "byok-openai": {
      available: true,
      authenticated: true,
      endpointLabel: "api.openai.com",
      detail: "BYOK HTTPS · api.openai.com",
      models: BYOK_OPENAI_DEFAULT_MODELS,
    },
    "byok-anthropic": {
      available: true,
      authenticated: true,
      endpointLabel: "api.anthropic.com",
      detail: "BYOK HTTPS · api.anthropic.com",
      models: BYOK_ANTHROPIC_DEFAULT_MODELS,
    },
    ollama: {
      available: true,
      authenticated: true,
      version: "0.6.5",
      endpointLabel: "127.0.0.1:11434 (loopback)",
      detail: "Loopback SSRF-guarded · 127.0.0.1:11434",
      models: OLLAMA_DEFAULT_MODELS,
    },
    mlx: {
      available: true,
      authenticated: true,
      version: "0.24.1",
      endpointLabel: "127.0.0.1:8080 (loopback)",
      detail: "Loopback SSRF-guarded · 127.0.0.1:8080",
      models: MLX_DEFAULT_MODELS,
    },
  };
  return AGENT_RUNTIME_OPTIONS.map((option) => ({
    ...option,
    ...metaById[option.id],
  }));
}

function mockPathsMatch(left: string, right: string): boolean {
  return normalizeMockPath(left) === normalizeMockPath(right);
}

function normalizeMockPath(candidate: string): string {
  return candidate.replace(/\/+$/, "") || "/";
}

function mockActivityState(sessions: SessionSnapshot[]): SessionActivityState {
  return {
    sessions: sessions.map(({ events: _events, ...session }) => ({ ...session })),
    activeCount: sessions.filter((session) => session.runnerActive).length,
    maxConcurrentSessions: 3,
  };
}

function mockDeliveryStatus(session: SessionSnapshot, withPullRequest = false): DeliveryStatus {
  const eligible = session.workspace.strategy === "worktree" && session.workspace.managed && !session.workspace.removedAt;
  return {
    eligible,
    reason: eligible ? undefined : "Review & Ship is available only for Desk-managed isolated worktrees.",
    branch: session.workspace.branch,
    baseBranch: session.workspace.baseBranch,
    baseCommit: session.workspace.baseCommit,
    dirtyFiles: eligible ? 3 : 0,
    stagedFiles: 0,
    untrackedFiles: eligible ? 1 : 0,
    ahead: 0,
    behind: 0,
    remoteConfigured: eligible,
    pushed: withPullRequest,
    ghAvailable: true,
    pullRequest: withPullRequest ? {
      number: 42,
      url: "https://github.com/example/nas-copilot-desk/pull/42",
      state: "OPEN",
      draft: false,
      mergeState: "CLEAN",
      headBranch: session.workspace.branch ?? "desk/mock",
      baseBranch: session.workspace.baseBranch ?? "main",
    } : undefined,
    checks: withPullRequest ? [{ name: "test", status: "passed", link: "https://github.com/example/checks" }] : [],
    checksPassed: withPullRequest,
    mergeConfirmation: withPullRequest ? "MERGE #42" : undefined,
    refreshedAt: new Date().toISOString(),
  };
}

function mockDirectoryListing(
  directoryPath: string,
  workspaceRoot: string,
  projects: WorkspaceDirectory[],
): WorkspaceDirectoryListing {
  const parent = directoryPath.replace(/\/$/, "") || "/";
  if (parent === workspaceRoot) return { parent, directories: projects };

  const project = projects.find((item) => parent === item.path);
  if (project) {
    const names = project.name === "nas-copilot-desk" ? ["apps", "docs", "packages", "scripts"] : ["docs", "src"];
    return {
      parent,
      directories: names.map((name) => ({ name, path: `${parent}/${name}`, git: false })),
    };
  }

  if (parent === `${workspaceRoot}/nas-copilot-desk/apps`) {
    return {
      parent,
      directories: ["server", "web"].map((name) => ({ name, path: `${parent}/${name}`, git: false })),
    };
  }

  return { parent, directories: [] };
}

function cloneSession(session: SessionSnapshot): SessionSnapshot {
  return {
    ...session,
    events: [...session.events],
    promptQueue: session.promptQueue.map((item) => ({ ...item })),
    pendingApproval: session.pendingApproval ? { ...session.pendingApproval } : undefined,
    settings: { ...session.settings },
    memory: {
      ...session.memory,
      nativeAutoCompact: { ...session.memory.nativeAutoCompact },
    },
  };
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(`${apiBase}${path}`);
  if (!response.ok) throw await responseError(response);
  return response.json() as Promise<T>;
}

async function postJson<T = unknown>(path: string, body: unknown, csrfToken?: string): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await responseError(response);
  return response.json() as Promise<T>;
}

async function patchJson<T = unknown>(path: string, body: unknown, csrfToken?: string): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await responseError(response);
  return response.json() as Promise<T>;
}

async function deleteJson(path: string, csrfToken?: string, body?: unknown): Promise<void> {
  const response = await fetch(`${apiBase}${path}`, {
    method: "DELETE",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw await responseError(response);
}

async function deleteJsonResponse<T>(path: string, csrfToken?: string): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, {
    method: "DELETE",
    headers: csrfToken ? { "x-csrf-token": csrfToken } : undefined,
  });
  if (!response.ok) throw await responseError(response);
  return response.json() as Promise<T>;
}

function errorMessage(status: number): string {
  if (status === 401) return "Your Desk session has expired. Sign in again.";
  if (status === 403) return "Access denied by the Tailscale or GitHub allowlist.";
  return `Request failed: ${status}`;
}

function clientError(status: number): DeskClientError {
  return new DeskClientError(status, errorMessage(status));
}

async function responseError(response: Response): Promise<DeskClientError> {
  try {
    const body = await response.json() as { error?: { message?: string } };
    if (body.error?.message) return new DeskClientError(response.status, body.error.message);
  } catch {
    // Fall back to the status-only message when the server body is unavailable.
  }
  return clientError(response.status);
}
