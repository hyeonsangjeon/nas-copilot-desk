import type { AgentRuntime, AgentRuntimeKind, ApprovalRiskCategory, ApprovalRiskLevel, ClaudeRuntimeStatus, CopilotMode, CopilotRuntimeStatus, DeliveryStatus, DeskEvent, DeskPushSubscription, DeskSessionStatus, ModelCatalogSnapshot, PreviewServiceView, ProjectMemoryEntry, PromptQueueAction, QueuedPrompt, RuntimeCenterSnapshot, SessionModelOption, SessionSettings, SessionSettingsOptions, SessionWorkspace, WorkspaceStrategy } from "@nas-copilot-desk/core";

export interface SessionSnapshot {
  sessionId: string;
  name?: string;
  pinned: boolean;
  projectRoot: string;
  workspace: SessionWorkspace;
  status: DeskSessionStatus;
  events: DeskEvent[];
  settings: SessionSettings;
  mode: CopilotMode;
  runtime: AgentRuntime;
  runtimeSessionIds: Partial<Record<AgentRuntime, string>>;
  createdAt: string;
  updatedAt: string;
  acpSessionId?: string;
  restored?: boolean;
  resumeNote?: string;
  memory: SessionMemoryView;
  pendingApproval?: {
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
  };
  promptQueue: QueuedPrompt[];
  runnerActive: boolean;
  promptActive: boolean;
  latestAgentMessage?: string;
}

export type SessionActivitySnapshot = Omit<SessionSnapshot, "events">;

export interface SessionActivityState {
  sessions: SessionActivitySnapshot[];
  activeCount: number;
  maxConcurrentSessions: number;
}

export interface SessionMemoryView {
  turnCount: number;
  retainedTurns: number;
  recentFileCount: number;
  compactionCount: number;
  lastCompactedAt?: string;
  fallbackUsedAt?: string;
  nativeAutoCompact: {
    enabled: true;
    startsAtPercent: 80;
    pausesAtPercent: 95;
  };
}

export interface AuthenticatedUser {
  githubId: number;
  githubLogin: string;
  tailscaleLogin: string;
}

export interface WorkspaceDirectory {
  name: string;
  path: string;
  git: boolean;
}

export interface WorkspaceDirectoryListing {
  parent: string;
  directories: WorkspaceDirectory[];
}

export interface WorkspaceProjectProvisionInput {
  kind: "clone" | "folder";
  root: string;
  name?: string;
  repository?: string;
}

export interface WorkspaceProjectProvisionResult {
  project: WorkspaceDirectory;
  projects: WorkspaceDirectory[];
}

export interface ProjectWorkspaceInspection {
  sourceRoot: string;
  isGit: boolean;
  repositoryRoot?: string;
  relativePath?: string;
  branch?: string;
  head?: string;
  dirty: boolean;
  recommendedStrategy: "direct" | "worktree";
}

export interface SessionEventPage {
  events: DeskEvent[];
  hasMore: boolean;
}

export interface UploadedWorkspaceFile {
  name: string;
  path: string;
  relativePath: string;
  size: number;
  type: string;
}

export interface CopilotPluginView {
  name: string;
  detail: string;
}

export interface CopilotSkillView {
  name: string;
  description: string;
  source: string;
  enabled: boolean;
}

export interface CopilotMcpServerView {
  name: string;
  source: string;
  transport: string;
}

export interface CopilotPluginInventory {
  plugins: CopilotPluginView[];
  skills: CopilotSkillView[];
  mcpServers: CopilotMcpServerView[];
  output: string;
  refreshedAt: string;
}

export interface ProjectMemoryInventory {
  entries: ProjectMemoryEntry[];
}

export interface WorkspaceCheckpoint {
  checkpointId: string;
  sessionId: string;
  commit: string;
  label: string;
  createdAt: string;
  automatic: boolean;
  changedFiles: number;
}

export interface WorkspaceCheckpointInventory {
  checkpoints: WorkspaceCheckpoint[];
}

export interface WorkspaceCheckpointRestore extends WorkspaceCheckpointInventory {
  restored: WorkspaceCheckpoint;
  safetyCheckpoint: WorkspaceCheckpoint;
}

export type WorkspaceReviewFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "unmerged" | "untracked";

export interface WorkspaceReviewFile {
  path: string;
  previousPath?: string;
  status: WorkspaceReviewFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions?: number;
  deletions?: number;
  binary?: boolean;
}

export interface WorkspaceReview {
  requestedPath: string;
  repositoryRoot?: string;
  isGit: boolean;
  branch?: string;
  head?: string;
  clean: boolean;
  files: WorkspaceReviewFile[];
  diff: string;
  diffTruncated: boolean;
  refreshedAt: string;
}

export interface BootstrapPayload {
  mode: "mock" | "live";
  authMode: "local-dev" | "github-tailscale";
  user: AuthenticatedUser;
  settingsOptions: SessionSettingsOptions;
  modelCatalog: ModelCatalogSnapshot;
  agentRuntimes: AgentRuntimeAvailability[];
  projectRoots: string[];
  projects: WorkspaceDirectory[];
  sessions: SessionSnapshot[];
  maxConcurrentSessions: number;
  worktreesEnabled: boolean;
  previewEnabled: boolean;
  previewOrigin?: string;
  pushEnabled: boolean;
  vapidPublicKey?: string;
  alwaysApproveGitPush?: boolean;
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

export interface AuthState {
  user: AuthenticatedUser;
  authMode: "local-dev" | "github-tailscale";
  csrfToken?: string;
}

export interface DeskClient {
  me(): Promise<AuthState>;
  bootstrap(): Promise<BootstrapPayload>;
  listDirectories(path: string): Promise<WorkspaceDirectoryListing>;
  provisionProject(input: WorkspaceProjectProvisionInput): Promise<WorkspaceProjectProvisionResult>;
  inspectWorkspace(path: string): Promise<ProjectWorkspaceInspection>;
  reviewWorkspace(path: string): Promise<WorkspaceReview>;
  uploadFiles(projectRoot: string, files: File[]): Promise<UploadedWorkspaceFile[]>;
  listPlugins(): Promise<CopilotPluginInventory>;
  installPlugin(source: string): Promise<CopilotPluginInventory>;
  updatePlugin(name?: string): Promise<CopilotPluginInventory>;
  uninstallPlugin(name: string): Promise<CopilotPluginInventory>;
  getCopilotRuntime(refresh?: boolean): Promise<CopilotRuntimeStatus>;
  getModelCatalog(refresh?: boolean): Promise<ModelCatalogSnapshot>;
  getRuntimes(refresh?: boolean): Promise<{ runtimes: AgentRuntimeAvailability[]; refreshedAt: string }>;
  updateCopilotRuntime(): Promise<CopilotRuntimeStatus>;
  getClaudeRuntime(refresh?: boolean): Promise<ClaudeRuntimeStatus>;
  listProjectMemory(sessionId: string): Promise<ProjectMemoryInventory>;
  addProjectMemory(sessionId: string, text: string): Promise<ProjectMemoryInventory>;
  deleteProjectMemory(sessionId: string, memoryId: string): Promise<ProjectMemoryInventory>;
  listCheckpoints(sessionId: string): Promise<WorkspaceCheckpointInventory>;
  createCheckpoint(sessionId: string, label?: string): Promise<WorkspaceCheckpointInventory>;
  restoreCheckpoint(sessionId: string, checkpointId: string): Promise<WorkspaceCheckpointRestore>;
  deleteCheckpoint(sessionId: string, checkpointId: string): Promise<WorkspaceCheckpointInventory>;
  createSession(projectRoot: string, settings: SessionSettings, mode: CopilotMode, workspaceStrategy?: WorkspaceStrategy, runtime?: AgentRuntime): Promise<SessionSnapshot>;
  handoffSession(sessionId: string, runtime: AgentRuntime): Promise<SessionSnapshot>;
  listSessionEvents(sessionId: string, beforeSeq?: number, limit?: number): Promise<SessionEventPage>;
  getRuntimeCenter(sessionId: string): Promise<RuntimeCenterSnapshot>;
  createPreview(sessionId: string, port: number, label?: string): Promise<PreviewServiceView>;
  deletePreview(sessionId: string, previewId: string): Promise<void>;
  subscribePush(subscription: DeskPushSubscription): Promise<void>;
  unsubscribePush(endpoint: string): Promise<void>;
  getDeliveryStatus(sessionId: string): Promise<DeliveryStatus>;
  commitDelivery(sessionId: string, message: string): Promise<DeliveryStatus>;
  pushDelivery(sessionId: string): Promise<DeliveryStatus>;
  createDeliveryPullRequest(sessionId: string, input: { title: string; body: string; draft: boolean }): Promise<DeliveryStatus>;
  mergeDelivery(sessionId: string, input: { confirmation: string; method: "merge" | "squash" | "rebase" }): Promise<DeliveryStatus>;
  prompt(sessionId: string, text: string, mode: CopilotMode): Promise<SessionSnapshot>;
  compactSession(sessionId: string, focus?: string): Promise<SessionSnapshot>;
  managePromptQueue(sessionId: string, queueId: string, action: PromptQueueAction): Promise<SessionSnapshot>;
  resolveApproval(sessionId: string, approvalId: string, optionId: string): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  stopSession(sessionId: string): Promise<SessionSnapshot>;
  cleanupWorktree(sessionId: string, force?: boolean): Promise<SessionSnapshot>;
  updateSessionModel(sessionId: string, model: SessionSettings["model"]): Promise<SessionSnapshot>;
  updateSessionMetadata(sessionId: string, metadata: { name?: string; pinned?: boolean }): Promise<SessionSnapshot>;
  disposeSession(sessionId: string): Promise<void>;
  logout(): Promise<void>;
  setCsrfToken(token: string | undefined): void;
  subscribe(sessionId: string, onEvent: (event: DeskEvent) => void, onState?: (state: "open" | "closed" | "error") => void): () => void;
  subscribeSessions(onActivity: (state: SessionActivityState) => void, onState?: (state: "open" | "closed" | "error") => void): () => void;
}
