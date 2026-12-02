import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import WebSocket from "ws";
import { assertIdentityOnlyScope, csrfFromCookie, createFakeProvider } from "./auth.js";
import { createDeskServer } from "./http.js";
import type { DeskServerConfig } from "./config.js";
import type { WorkspaceReview } from "./workspace-review.js";

const logger = {
  info() {},
  warn() {},
  error() {},
};

describe("Desk HTTP/WebSocket integration", () => {
  it("listens on a Unix socket, replaces stale sockets, chmods 0600, and removes its socket on close", async () => {
    const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), "desk-runtime-"));
    const socketPath = path.join(runtimeDir, "desk.sock");
    const staleServer = http.createServer((_request, response) => response.end("stale"));
    await new Promise<void>((resolve) => staleServer.listen(socketPath, resolve));
    await new Promise<void>((resolve, reject) => staleServer.close((error) => (error ? reject(error) : resolve())));

    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        unixSocket: socketPath,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
    );
    await desk.listen();
    try {
      const health = await requestUnixJson<{ ok: boolean }>(socketPath, "/health");
      assert.deepEqual(health, { ok: true });
      const stat = await fs.lstat(socketPath);
      assert.equal(stat.isSocket(), true);
      assert.equal(stat.mode & 0o777, 0o600);
    } finally {
      await desk.close();
    }
    await assert.rejects(() => fs.lstat(socketPath), { code: "ENOENT" });
  });

  it("refuses to replace an active Unix socket listener", async () => {
    const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), "desk-runtime-"));
    const socketPath = path.join(runtimeDir, "desk.sock");
    const activeServer = http.createServer((_request, response) => response.end("active"));
    await new Promise<void>((resolve) => activeServer.listen(socketPath, resolve));
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        unixSocket: socketPath,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
    );
    try {
      await assert.rejects(() => desk.listen(), (error) => error instanceof Error && "code" in error && error.code === "unix_socket_in_use");
      const body = await requestUnixText(socketPath, "/health");
      assert.equal(body, "active");
    } finally {
      await desk.close().catch(() => undefined);
      await new Promise<void>((resolve, reject) => activeServer.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("rejects an unsafe Unix socket path that exists as a regular file", async () => {
    const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), "desk-runtime-"));
    const socketPath = path.join(runtimeDir, "desk.sock");
    await fs.writeFile(socketPath, "not a socket");
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        unixSocket: socketPath,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
    );
    await assert.rejects(() => desk.listen(), (error) => error instanceof Error && "code" in error && error.code === "unsafe_unix_socket_path");
    await desk.close().catch(() => undefined);
  });

  it("creates a mock ACP session, streams events, and resolves approval", async () => {
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const health = await fetch(`${baseUrl}/health`).then((response) => response.json());
      assert.deepEqual(health, { ok: true });

      const bootstrap = await fetch(`${baseUrl}/api/bootstrap`).then((response) => response.json()) as {
        settingsOptions: {
          defaults: { model: string; reasoningEffort: string; longContext: boolean; permissionMode: string };
          models: Array<{ id: string; runtimes: string[] }>;
        };
        modelCatalog: { models: unknown[]; source: string; stale: boolean };
        maxConcurrentSessions: number;
        alwaysApproveGitPush: boolean;
        agentRuntimes: Array<{
          id: string;
          kind: string;
          supportsTools: boolean;
          available: boolean;
          authenticated: boolean;
        }>;
      };
      assert.deepEqual(bootstrap.settingsOptions.defaults, {
        model: "claude-sonnet-4.5",
        reasoningEffort: "max",
        longContext: true,
        permissionMode: "ask",
      });
      assert.equal(bootstrap.alwaysApproveGitPush, true);
      assert.ok(bootstrap.settingsOptions.models.length >= bootstrap.modelCatalog.models.length);
      assert.ok(bootstrap.settingsOptions.models.some((model) => model.id === "claude-sonnet-4.5"));
      assert.ok(bootstrap.settingsOptions.models.some((model) => model.id === "qwen2.5-coder:32b" && model.runtimes.includes("ollama")));
      assert.ok(bootstrap.settingsOptions.models.some((model) => model.runtimes.includes("mlx")));
      const refreshedModels = await fetch(`${baseUrl}/api/models?refresh=1`).then((response) => response.json()) as {
        models: unknown[];
        source: string;
      };
      assert.equal(refreshedModels.models.length, bootstrap.modelCatalog.models.length);
      assert.equal(bootstrap.maxConcurrentSessions, 3);
      assert.equal(bootstrap.agentRuntimes.length, 7);
      for (const id of ["copilot", "claude", "codex", "byok-openai", "byok-anthropic", "ollama", "mlx"]) {
        assert.ok(
          bootstrap.agentRuntimes.some((runtime) => runtime.id === id && runtime.available && runtime.authenticated),
          `expected runtime ${id} to be available in mock bootstrap`,
        );
      }

      const runtimesPayload = await fetch(`${baseUrl}/api/runtimes?refresh=1`).then((response) => response.json()) as {
        runtimes: Array<{ id: string; kind: string; supportsTools: boolean; available: boolean }>;
        refreshedAt: string;
      };
      assert.equal(runtimesPayload.runtimes.length, 7);
      assert.ok(runtimesPayload.refreshedAt);

      const claudeRuntime = await fetch(`${baseUrl}/api/claude/runtime?refresh=1`).then((response) => response.json()) as {
        installed: boolean;
        authenticated: boolean;
        currentVersion?: string;
        authMethod?: string;
      };
      assert.equal(claudeRuntime.installed, true);
      assert.equal(claudeRuntime.authenticated, true);
      assert.equal(claudeRuntime.currentVersion, "mock");
      assert.notEqual(claudeRuntime.authMethod, "github-copilot");

      const created = (await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectRoot: "/workspace/project",
          settings: { model: "gpt-5-codex", reasoningEffort: "high", longContext: false, permissionMode: "ask" },
          mode: "plan",
        }),
      }).then((response) => response.json())) as { sessionId: string; mode: string; events: unknown[]; settings: { model: string; reasoningEffort: string; longContext: boolean; permissionMode: string } };
      assert.ok(created.sessionId);
      assert.equal(created.mode, "plan");
      assert.deepEqual(created.settings, { model: "gpt-5-codex", reasoningEffort: "high", longContext: false, permissionMode: "ask" });

      const renamed = await fetch(`${baseUrl}/api/sessions/${created.sessionId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Mobile release", pinned: true }),
      });
      assert.equal(renamed.status, 200);
      const renamedSnapshot = await renamed.json() as { name?: string; pinned: boolean };
      assert.equal(renamedSnapshot.name, "Mobile release");
      assert.equal(renamedSnapshot.pinned, true);

      const modelChanged = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/model`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4.5" }),
      });
      assert.equal(modelChanged.status, 200);
      const modelChangedSnapshot = await modelChanged.json() as { sessionId: string; settings: { model: string }; events: unknown[] };
      assert.equal(modelChangedSnapshot.sessionId, created.sessionId);
      assert.equal(modelChangedSnapshot.settings.model, "claude-sonnet-4.5");
      assert.equal(modelChangedSnapshot.events.length, created.events.length);

      const handedToClaude = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runtime: "claude" }),
      });
      assert.equal(handedToClaude.status, 200);
      const handedToClaudeSnapshot = await handedToClaude.json() as { sessionId: string; runtime: string; settings: { model: string } };
      assert.equal(handedToClaudeSnapshot.sessionId, created.sessionId);
      assert.equal(handedToClaudeSnapshot.runtime, "claude");
      assert.equal(handedToClaudeSnapshot.settings.model, "claude-sonnet-4.5");

      const stopCandidate = (await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot: "/workspace/project" }),
      }).then((response) => response.json())) as { sessionId: string };
      const stopped = await fetch(`${baseUrl}/api/sessions/${stopCandidate.sessionId}/stop`, { method: "POST" });
      assert.equal(stopped.status, 200);
      const afterStop = await fetch(`${baseUrl}/api/bootstrap`).then((response) => response.json()) as {
        sessions: Array<{ sessionId: string; events: unknown[] }>;
      };
      assert.ok(afterStop.sessions.some((item) => item.sessionId === stopCandidate.sessionId && item.events.length > 0));

      const invalidSettings = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot: "/workspace/project", settings: { model: "--bad" } }),
      });
      assert.equal(invalidSettings.status, 400);

      const invalidMode = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot: "/workspace/project", mode: "--mode=autopilot" }),
      });
      assert.equal(invalidMode.status, 400);

      const disposable = (await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot: "/workspace/project" }),
      }).then((response) => response.json())) as { sessionId: string };
      const disposed = await fetch(`${baseUrl}/api/sessions/${disposable.sessionId}`, { method: "DELETE" });
      assert.equal(disposed.status, 204);
      const afterDispose = await fetch(`${baseUrl}/api/bootstrap`).then((response) => response.json()) as {
        sessions: Array<{ sessionId: string }>;
      };
      assert.equal(afterDispose.sessions.some((item) => item.sessionId === disposable.sessionId), false);

      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const activity: Array<{ activeCount: number; maxConcurrentSessions: number }> = [];
      const activityWs = new WebSocket(`ws://127.0.0.1:${port}/ws?scope=sessions`);
      activityWs.on("message", (data) => {
        const message = JSON.parse(String(data)) as { state?: { activeCount: number; maxConcurrentSessions: number } };
        if (message.state) activity.push(message.state);
      });
      await onceOpen(activityWs);
      await waitFor(() => activity.length > 0);
      assert.equal(activity.at(-1)?.maxConcurrentSessions, 3);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?sessionId=${created.sessionId}`);
      ws.on("message", (data) => {
        const message = JSON.parse(String(data)) as { event?: { type: string; payload: Record<string, unknown> } };
        if (message.event) events.push(message.event);
      });
      await onceOpen(ws);

      const invalidPromptMode = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "do not run", mode: "--mode=autopilot" }),
      });
      assert.equal(invalidPromptMode.status, 400);

      await fetch(`${baseUrl}/api/sessions/${created.sessionId}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "approval demo", mode: "plan" }),
      });
      await waitFor(() => activity.some((state) => state.activeCount === 1));

      await waitFor(() => events.some((event) => event.type === "approval.requested"));
      const approval = events.find((event) => event.type === "approval.requested");
      assert.ok(approval);
      await fetch(`${baseUrl}/api/sessions/${created.sessionId}/approvals/${approval.payload.approvalId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optionId: "reject" }),
      });

      await waitFor(() => events.some((event) => event.type === "timeline.agent_text_done"));
      assert.ok(events.some((event) => event.type === "approval.resolved"));
      assert.ok(events.some((event) => event.type === "tool.started"));
      assert.ok(events.some((event) => event.type === "timeline.user_message" && event.payload.mode === "plan"));

      await waitFor(() => events.some((event) => event.type === "session.status" && event.payload.status === "completed"));
      const compacted = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/compact`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ focus: "Keep the current plan and changed files" }),
      });
      assert.equal(compacted.status, 200);
      const compactedSnapshot = await compacted.json() as { memory: { compactionCount: number }; events: Array<{ type: string }> };
      assert.equal(compactedSnapshot.memory.compactionCount, 1);
      assert.ok(compactedSnapshot.events.some((event) => event.type === "memory.compacted"));

      const handedBack = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runtime: "copilot" }),
      });
      assert.equal(handedBack.status, 200);
      const handedBackSnapshot = await handedBack.json() as {
        sessionId: string;
        runtime: string;
        runtimeSessionIds: { claude?: string };
      };
      assert.equal(handedBackSnapshot.sessionId, created.sessionId);
      assert.equal(handedBackSnapshot.runtime, "copilot");
      assert.ok(handedBackSnapshot.runtimeSessionIds.claude);
      ws.close();
      activityWs.close();
    } finally {
      await desk.close();
    }
  });

  it("wires authenticated Copilot plugin inventory and mutation routes", async () => {
    const calls: string[] = [];
    const inventory = {
      plugins: [{ name: "review-kit", detail: "review-kit  v1.0.0" }],
      skills: [{ name: "review", description: "Review changes", source: "workspace", enabled: true }],
      mcpServers: [{ name: "github", source: "user", transport: "http" }],
      output: "review-kit  v1.0.0",
      refreshedAt: "2026-07-16T00:00:00.000Z",
    };
    const pluginManager = {
      async list() { calls.push("list"); return inventory; },
      async install(source: unknown) { calls.push(`install:${String(source)}`); return inventory; },
      async update(name: unknown) { calls.push(`update:${String(name)}`); return inventory; },
      async updateAll() { calls.push("update:all"); return inventory; },
      async uninstall(name: unknown) { calls.push(`uninstall:${String(name)}`); return inventory; },
    };
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
      { pluginManager },
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const listed = await fetch(`${baseUrl}/api/plugins`).then((response) => response.json());
      assert.deepEqual(listed, inventory);
      const post = (path: string, body: unknown) => fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal((await post("/api/plugins/install", { source: "owner/repo" })).status, 200);
      assert.equal((await post("/api/plugins/update", { name: "review-kit" })).status, 200);
      assert.equal((await post("/api/plugins/update", {})).status, 200);
      assert.equal((await post("/api/plugins/uninstall", { name: "review-kit" })).status, 200);
      assert.deepEqual(calls, ["list", "install:owner/repo", "update:review-kit", "update:all", "uninstall:review-kit"]);
    } finally {
      await desk.close();
    }
  });

  it("wires authenticated Copilot runtime status and manual update routes", async () => {
    const calls: string[] = [];
    const current = {
      currentVersion: "1.0.71",
      latestVersion: "1.0.75",
      updateAvailable: true,
      channel: "stable" as const,
      checkedAt: "2026-07-25T00:00:00.000Z",
    };
    const updated = { ...current, currentVersion: "1.0.75", updateAvailable: false };
    const copilotRuntimeManager = {
      async status(refresh?: boolean) {
        calls.push(`status:${String(refresh)}`);
        return current;
      },
      async update() {
        calls.push("update");
        return updated;
      },
    };
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
      { copilotRuntimeManager },
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const statusResponse = await fetch(`${baseUrl}/api/copilot/runtime?refresh=1`);
      assert.equal(statusResponse.status, 200);
      assert.deepEqual(await statusResponse.json(), current);

      const updateResponse = await fetch(`${baseUrl}/api/copilot/runtime/update`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(updateResponse.status, 200);
      assert.deepEqual(await updateResponse.json(), updated);
      assert.deepEqual(calls, ["status:true", "update"]);
    } finally {
      await desk.close();
    }
  });

  it("wires persistent project memory and reversible checkpoint routes", async () => {
    const calls: string[] = [];
    const checkpoint = {
      checkpointId: "11111111-1111-4111-8111-111111111111",
      sessionId: "placeholder",
      commit: "abc1234",
      label: "Before refactor",
      createdAt: "2026-07-22T00:00:00.000Z",
      automatic: false,
      changedFiles: 2,
    };
    const checkpointManager = {
      async list(_path: unknown, sessionId: unknown) { calls.push("list"); return [{ ...checkpoint, sessionId: String(sessionId) }]; },
      async create(_path: unknown, sessionId: unknown, label?: unknown) { calls.push(`create:${String(label)}`); return [{ ...checkpoint, sessionId: String(sessionId) }]; },
      async restore(_path: unknown, sessionId: unknown, _checkpointId: unknown) {
        calls.push("restore");
        const value = { ...checkpoint, sessionId: String(sessionId) };
        return { restored: value, safetyCheckpoint: { ...value, automatic: true }, checkpoints: [value] };
      },
      async remove(_path: unknown, _sessionId: unknown, _checkpointId: unknown) { calls.push("remove"); return []; },
    };
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
      { checkpointManager },
    );
    const session = desk.supervisor.createSession("/workspace/project");
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    const json = (method: string, route: string, body?: unknown) => fetch(`${baseUrl}${route}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    try {
      const added = await json("POST", `/api/sessions/${session.sessionId}/project-memory`, { text: "Use the public API." });
      assert.equal(added.status, 201);
      const memory = await added.json() as { entries: Array<{ memoryId: string; text: string }> };
      assert.equal(memory.entries[0]?.text, "Use the public API.");
      assert.equal((await json("DELETE", `/api/sessions/${session.sessionId}/project-memory/${memory.entries[0]!.memoryId}`)).status, 200);

      assert.equal((await json("GET", `/api/sessions/${session.sessionId}/checkpoints`)).status, 200);
      assert.equal((await json("POST", `/api/sessions/${session.sessionId}/checkpoints`, { label: "Before refactor" })).status, 201);
      assert.equal((await json("POST", `/api/sessions/${session.sessionId}/checkpoints/${checkpoint.checkpointId}/restore`, {})).status, 200);
      assert.equal((await json("DELETE", `/api/sessions/${session.sessionId}/checkpoints/${checkpoint.checkpointId}`)).status, 200);
      assert.deepEqual(calls, ["list", "create:Before refactor", "restore", "remove"]);
    } finally {
      await desk.close();
    }
  });

  it("serves a read-only workspace review through the authenticated API", async () => {
    const calls: unknown[] = [];
    const review: WorkspaceReview = {
      requestedPath: "/workspace/project",
      repositoryRoot: "/workspace/project",
      isGit: true,
      branch: "feature/mobile-command-center",
      head: "abc1234",
      clean: false,
      files: [{ path: "src/app.ts", status: "modified", staged: false, unstaged: true, additions: 3, deletions: 1 }],
      diff: "@@ -1 +1 @@\n-old\n+new",
      diffTruncated: false,
      refreshedAt: "2026-07-16T00:00:00.000Z",
    };
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
      { reviewManager: { async review(candidate) { calls.push(candidate); return review; } } },
    );
    const { port } = await desk.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/workspace/review?path=${encodeURIComponent("/workspace/project")}`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), review);
      assert.deepEqual(calls, ["/workspace/project"]);
    } finally {
      await desk.close();
    }
  });

  it("uploads multipart files into the selected workspace without overwriting existing files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-http-upload-"));
    const worktree = path.join(root, "project");
    await fs.mkdir(worktree);
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: [root],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const firstForm = new FormData();
      firstForm.append("projectRoot", worktree);
      firstForm.append("files", new Blob(["first"], { type: "text/plain" }), "notes.txt");
      const firstResponse = await fetch(`${baseUrl}/api/uploads`, { method: "POST", body: firstForm });
      assert.equal(firstResponse.status, 201);
      const first = await firstResponse.json() as { files: Array<{ name: string; path: string; size: number }> };
      assert.deepEqual(first.files, [{ name: "notes.txt", path: path.join(worktree, "notes.txt"), relativePath: "notes.txt", size: 5, type: "text/plain" }]);

      const secondForm = new FormData();
      secondForm.append("projectRoot", worktree);
      secondForm.append("files", new Blob(["second"], { type: "text/plain" }), "notes.txt");
      const second = await fetch(`${baseUrl}/api/uploads`, { method: "POST", body: secondForm }).then((response) => response.json()) as {
        files: Array<{ name: string }>;
      };
      assert.equal(second.files[0].name, "notes (1).txt");
      assert.equal(await fs.readFile(path.join(worktree, "notes.txt"), "utf8"), "first");
      assert.equal(await fs.readFile(path.join(worktree, "notes (1).txt"), "utf8"), "second");

      const outsideForm = new FormData();
      outsideForm.append("projectRoot", os.tmpdir());
      outsideForm.append("files", new Blob(["blocked"]), "blocked.txt");
      const outside = await fetch(`${baseUrl}/api/uploads`, { method: "POST", body: outsideForm });
      assert.equal(outside.status, 403);
    } finally {
      await desk.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("discovers projects and browses only directories inside the configured workspace", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "desk-projects-"));
    await fs.mkdir(path.join(workspace, "alpha", ".git"), { recursive: true });
    await fs.mkdir(path.join(workspace, "alpha", "src"), { recursive: true });
    await fs.mkdir(path.join(workspace, "beta"), { recursive: true });
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: [workspace],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const bootstrap = await fetch(`${baseUrl}/api/bootstrap`).then((response) => response.json()) as {
        projects: Array<{ name: string; path: string; git: boolean }>;
      };
      assert.deepEqual(bootstrap.projects, [
        { name: "alpha", path: path.join(workspace, "alpha"), git: true },
        { name: "beta", path: path.join(workspace, "beta"), git: false },
      ]);

      const listing = await fetch(`${baseUrl}/api/directories?path=${encodeURIComponent(path.join(workspace, "alpha"))}`).then((response) => response.json()) as {
        directories: Array<{ name: string }>;
      };
      assert.deepEqual(listing.directories.map((directory) => directory.name), ["src"]);

      const missingPath = await fetch(`${baseUrl}/api/directories`);
      assert.equal(missingPath.status, 400);
      const outside = await fetch(`${baseUrl}/api/directories?path=${encodeURIComponent(os.tmpdir())}`);
      assert.equal(outside.status, 403);

      const createdResponse = await fetch(`${baseUrl}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "folder", root: workspace, name: "gamma" }),
      });
      assert.equal(createdResponse.status, 201);
      const created = await createdResponse.json() as {
        project: { name: string; path: string; git: boolean };
        projects: Array<{ name: string }>;
      };
      assert.deepEqual(created.project, {
        name: "gamma",
        path: path.join(workspace, "gamma"),
        git: false,
      });
      assert.deepEqual(created.projects.map((project) => project.name), ["alpha", "beta", "gamma"]);
      assert.equal((await fs.stat(path.join(workspace, "gamma"))).isDirectory(), true);

      const rejectedRoot = await fetch(`${baseUrl}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "folder", root: os.tmpdir(), name: "blocked" }),
      });
      assert.equal(rejectedRoot.status, 403);
    } finally {
      await desk.close();
    }
  });

  it("sends content-free WebSocket heartbeat pings and logs connection lifecycle metadata", async () => {
    const infoRecords: Array<Record<string, unknown>> = [];
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      { ...logger, info(record) { infoRecords.push(record); } },
      { wsHeartbeatIntervalMs: 10 },
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const created = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot: "/workspace/project" }),
      }).then((response) => response.json()) as { sessionId: string };
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?sessionId=${created.sessionId}`);
      const ping = new Promise<Buffer>((resolve) => ws.once("ping", resolve));
      await onceOpen(ws);
      assert.equal((await ping).byteLength, 0);
      ws.close(1000);
      await onceClosedOrErrored(ws);
      await waitFor(() => infoRecords.some((record) => record.event === "ws.closed"));
      assert.ok(infoRecords.some((record) => record.event === "ws.connected" && record.sessionId === created.sessionId));
      assert.ok(infoRecords.some((record) => record.event === "ws.closed" && record.sessionId === created.sessionId));
      assert.equal(infoRecords.some((record) => "reason" in record || "payload" in record), false);
    } finally {
      await desk.close();
    }
  });

  it("protects static/app/api/ws behind Tailscale and GitHub auth", async () => {
    const webRoot = await fs.mkdtemp(path.join(os.tmpdir(), "desk-web-"));
    await fs.writeFile(path.join(webRoot, "index.html"), "<!doctype html><title>Desk</title><div>protected app</div>");
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: {
          mode: "github-tailscale",
          publicOrigin: "https://desk.example.test",
          githubClientId: "client-id",
          githubClientSecret: "client-secret",
          allowedGitHubUserIds: new Set([123]),
          allowedTailscaleLogins: new Set(["allowed@example.test", "other@example.test"]),
          sessionSecret: "0123456789abcdefghijklmnopqrstuvwxyz",
          idleTimeoutMs: 30 * 60 * 1000,
          absoluteTimeoutMs: 12 * 60 * 60 * 1000,
        },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
      { authProvider: createFakeProvider({ id: 123, login: "allowed-gh" }), webRoot },
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const unauth = await fetch(`${baseUrl}/`, { redirect: "manual" });
      assert.equal(unauth.status, 302);
      assert.equal(unauth.headers.get("location"), "/auth/login");
      assert.equal(unauth.headers.get("x-content-type-options"), "nosniff");
      assert.equal(unauth.headers.get("x-frame-options"), "DENY");
      assert.match(unauth.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);

      const deniedLogin = await fetch(`${baseUrl}/auth/login`, { redirect: "manual" });
      assert.equal(deniedLogin.status, 403);

      const unknownApi = await fetch(`${baseUrl}/api/missing`);
      assert.equal(unknownApi.status, 404);
      const unknownAuth = await fetch(`${baseUrl}/auth/missing`);
      assert.equal(unknownAuth.status, 404);

      const login = await fetch(`${baseUrl}/auth/login`, {
        redirect: "manual",
        headers: { "Tailscale-User-Login": "allowed@example.test" },
      });
      assert.equal(login.status, 302);
      const oauthCookie = setCookieHeader(login);
      assert.match(oauthCookie, /__Host-desk_oauth=/);
      assert.match(oauthCookie, /Secure/);
      assert.match(oauthCookie, /HttpOnly/);
      assert.match(oauthCookie, /SameSite=Lax/);
      assert.match(oauthCookie, /Path=\//);
      const state = new URL(login.headers.get("location")!).searchParams.get("state");
      assert.ok(state);

      const callback = await fetch(`${baseUrl}/auth/github/callback?code=fake-code&state=${state}`, {
        redirect: "manual",
        headers: {
          cookie: oauthCookie,
          "Tailscale-User-Login": "allowed@example.test",
        },
      });
      assert.equal(callback.status, 302);
      const sessionCookies = setCookieHeaders(callback).join("; ");
      assert.match(sessionCookies, /__Host-desk_session=/);
      assert.match(sessionCookies, /__Host-desk_csrf=/);
      assert.match(sessionCookies, /Secure/);
      assert.match(sessionCookies, /HttpOnly/);
      const csrf = csrfFromCookie(sessionCookies);
      assert.ok(csrf);

      const me = await fetch(`${baseUrl}/auth/me`, {
        headers: {
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
        },
      }).then((response) => response.json()) as { user: { githubId: number }; csrfToken: string };
      assert.equal(me.user.githubId, 123);
      assert.equal(me.csrfToken, csrf);

      const replayedByAnotherAllowedTailscaleUser = await fetch(`${baseUrl}/auth/me`, {
        headers: {
          cookie: sessionCookies,
          "Tailscale-User-Login": "other@example.test",
        },
      });
      assert.equal(replayedByAnotherAllowedTailscaleUser.status, 401);

      const staticResponse = await fetch(`${baseUrl}/`, {
        headers: {
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
        },
      });
      assert.equal(staticResponse.status, 200);
      assert.match(await staticResponse.text(), /protected app/);

      const noCsrf = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: {
          origin: "https://desk.example.test",
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ projectRoot: "/workspace/project" }),
      });
      assert.equal(noCsrf.status, 403);

      const badOrigin = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: {
          origin: "https://evil.example.test",
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({ projectRoot: "/workspace/project" }),
      });
      assert.equal(badOrigin.status, 403);

      const created = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: {
          origin: "https://desk.example.test",
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({ projectRoot: "/workspace/project" }),
      }).then((response) => response.json()) as { sessionId: string };
      assert.ok(created.sessionId);

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?sessionId=${created.sessionId}`, {
        headers: {
          origin: "https://desk.example.test",
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
        },
      });
      await onceOpen(ws);

      const rejectedWs = new WebSocket(`ws://127.0.0.1:${port}/ws?sessionId=${created.sessionId}`, {
        headers: {
          origin: "https://evil.example.test",
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
        },
      });
      await onceClosedOrErrored(rejectedWs);

      const logout = await fetch(`${baseUrl}/auth/logout`, {
        method: "POST",
        headers: {
          origin: "https://desk.example.test",
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
          "x-csrf-token": csrf,
        },
      });
      assert.equal(logout.status, 200);
      await desk.supervisor.cancel(created.sessionId);
      await onceClosedOrErrored(ws);
      const afterLogout = await fetch(`${baseUrl}/auth/me`, {
        headers: {
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
        },
      });
      assert.equal(afterLogout.status, 401);
    } finally {
      await desk.close();
    }
  });

  it("closes an authenticated WebSocket before sending after session expiry", async () => {
    const webRoot = await fs.mkdtemp(path.join(os.tmpdir(), "desk-web-"));
    await fs.writeFile(path.join(webRoot, "index.html"), "<!doctype html><title>Desk</title>");
    const config = authTestConfig({ idleTimeoutMs: 100, absoluteTimeoutMs: 100 });
    const desk = createDeskServer(
      config,
      logger,
      { authProvider: createFakeProvider({ id: 123, login: "allowed-gh" }), webRoot },
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const { sessionCookies, csrf } = await login(baseUrl);
      const created = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: {
          origin: "https://desk.example.test",
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({ projectRoot: "/workspace/project" }),
      }).then((response) => response.json()) as { sessionId: string };
      const received: unknown[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?sessionId=${created.sessionId}`, {
        headers: {
          origin: "https://desk.example.test",
          cookie: sessionCookies,
          "Tailscale-User-Login": "allowed@example.test",
        },
      });
      ws.on("message", (data) => received.push(JSON.parse(String(data))));
      await onceOpen(ws);
      await waitFor(() => received.length >= 1);
      const replayedCount = received.length;
      await new Promise((resolve) => setTimeout(resolve, 150));
      await desk.supervisor.cancel(created.sessionId);
      await onceClosedOrErrored(ws);
      assert.equal(received.length, replayedCount);
    } finally {
      await desk.close();
    }
  });

  it("denies a wrong GitHub numeric id during callback", async () => {
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: {
          mode: "github-tailscale",
          publicOrigin: "https://desk.example.test",
          githubClientId: "client-id",
          githubClientSecret: "client-secret",
          allowedGitHubUserIds: new Set([123]),
          allowedTailscaleLogins: new Set(["allowed@example.test"]),
          sessionSecret: "0123456789abcdefghijklmnopqrstuvwxyz",
          idleTimeoutMs: 30 * 60 * 1000,
          absoluteTimeoutMs: 12 * 60 * 60 * 1000,
        },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
      { authProvider: createFakeProvider({ id: 999, login: "wrong-gh" }) },
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const login = await fetch(`${baseUrl}/auth/login`, {
        redirect: "manual",
        headers: { "Tailscale-User-Login": "allowed@example.test" },
      });
      const state = new URL(login.headers.get("location")!).searchParams.get("state");
      const callback = await fetch(`${baseUrl}/auth/github/callback?code=fake-code&state=${state}`, {
        redirect: "manual",
        headers: {
          cookie: setCookieHeader(login),
          "Tailscale-User-Login": "allowed@example.test",
        },
      });
      assert.equal(callback.status, 403);
    } finally {
      await desk.close();
    }
  });

  it("enforces per-runtime readiness checks for unconfigured or unauthenticated official adapters", async () => {
    const desk = createDeskServer(
      {
        host: "127.0.0.1",
        port: 0,
        mode: "mock",
        auth: { mode: "local-dev", publicOrigin: "http://127.0.0.1" },
        projectRoots: ["/workspace/project"],
        promptTimeoutMs: 5000,
        cleanupDelayMs: 0,
        copilotExecutable: "copilot",
      },
      logger,
      {
        claudeRuntimeManager: {
          async status() {
            return { installed: true, authenticated: false, currentVersion: "2.1.0", checkedAt: new Date().toISOString() };
          },
        },
        runtimeManagers: {
          codex: {
            async status() {
              return {
                id: "codex",
                installed: true,
                authenticated: false,
                available: false,
                currentVersion: "0.42.0",
                detail: "Run 'codex login' or set OPENAI_API_KEY.",
                checkedAt: new Date().toISOString(),
              };
            },
          },
          "byok-openai": {
            async status() {
              return {
                id: "byok-openai",
                installed: true,
                authenticated: false,
                available: false,
                detail: "Set DESK_OPENAI_API_KEY to enable OpenAI-compatible BYOK.",
                checkedAt: new Date().toISOString(),
              };
            },
          },
          ollama: {
            async status() {
              return {
                id: "ollama",
                installed: false,
                authenticated: false,
                available: false,
                detail: "Ollama is not reachable.",
                checkedAt: new Date().toISOString(),
              };
            },
          },
        },
      },
    );
    const { port } = await desk.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const createFor = (runtime: string, model: string) => fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot: "/workspace/project", runtime, settings: { model } }),
      });

      const claudeRes = await createFor("claude", "claude-sonnet-4.5");
      assert.equal(claudeRes.status, 409);
      const claudeErr = await claudeRes.json() as { error: { code: string } };
      assert.equal(claudeErr.error.code, "claude_auth_required");

      const codexRes = await createFor("codex", "gpt-5-codex");
      assert.equal(codexRes.status, 409);
      const codexErr = await codexRes.json() as { error: { code: string } };
      assert.equal(codexErr.error.code, "codex_auth_required");

      const byokRes = await createFor("byok-openai", "gpt-5");
      assert.equal(byokRes.status, 409);
      const byokErr = await byokRes.json() as { error: { code: string } };
      assert.equal(byokErr.error.code, "byok_not_configured");

      const ollamaRes = await createFor("ollama", "qwen2.5-coder:32b");
      assert.equal(ollamaRes.status, 503);
      const ollamaErr = await ollamaRes.json() as { error: { code: string } };
      assert.equal(ollamaErr.error.code, "local_llm_unavailable");
    } finally {
      await desk.close();
    }
  });

  it("rejects non-empty GitHub OAuth scopes", () => {
    assert.doesNotThrow(() => assertIdentityOnlyScope({ scope: "" }));
    assert.throws(
      () => assertIdentityOnlyScope({ scope: "repo" }),
      (error) => error instanceof Error && "code" in error && error.code === "github_scope_not_allowed",
    );
  });
});

function authTestConfig(overrides: Partial<Extract<DeskServerConfig["auth"], { mode: "github-tailscale" }>> = {}): DeskServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    mode: "mock",
    auth: {
      mode: "github-tailscale",
      publicOrigin: "https://desk.example.test",
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      allowedGitHubUserIds: new Set([123]),
      allowedTailscaleLogins: new Set(["allowed@example.test", "other@example.test"]),
      sessionSecret: "0123456789abcdefghijklmnopqrstuvwxyz",
      idleTimeoutMs: 30 * 60 * 1000,
      absoluteTimeoutMs: 12 * 60 * 60 * 1000,
      ...overrides,
    },
    projectRoots: ["/workspace/project"],
    promptTimeoutMs: 5000,
    cleanupDelayMs: 0,
    copilotExecutable: "copilot",
  };
}

async function login(baseUrl: string): Promise<{ sessionCookies: string; csrf: string }> {
  const first = await fetch(`${baseUrl}/auth/login`, {
    redirect: "manual",
    headers: { "Tailscale-User-Login": "allowed@example.test" },
  });
  const state = new URL(first.headers.get("location")!).searchParams.get("state");
  const callback = await fetch(`${baseUrl}/auth/github/callback?code=fake-code&state=${state}`, {
    redirect: "manual",
    headers: {
      cookie: setCookieHeader(first),
      "Tailscale-User-Login": "allowed@example.test",
    },
  });
  const sessionCookies = setCookieHeaders(callback).join("; ");
  const csrf = csrfFromCookie(sessionCookies);
  assert.ok(csrf);
  return { sessionCookies, csrf };
}

function onceOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for predicate.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function setCookieHeaders(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  return headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""].filter(Boolean);
}

function setCookieHeader(response: Response): string {
  return setCookieHeaders(response).join("; ");
}

function onceClosedOrErrored(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    ws.once("close", () => resolve());
    ws.once("error", () => resolve());
  });
}

function requestUnixJson<T>(socketPath: string, requestPath: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: requestPath, method: "GET" }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("error", reject);
    request.end();
  });
}

function requestUnixText(socketPath: string, requestPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: requestPath, method: "GET" }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    request.on("error", reject);
    request.end();
  });
}
