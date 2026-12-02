import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FileSessionStore,
  MemorySessionStore,
  MAX_QUEUED_PROMPTS_PER_SESSION,
  MAX_STATE_FILE_BYTES,
  MAX_STORED_EVENTS_PER_SESSION,
  MAX_STORED_SESSIONS,
  SqliteSessionStore,
  serializeBoundedState,
} from "./session-store.js";
import type { StoredSession } from "./session-store.js";

describe("FileSessionStore", () => {
  it("writes state atomically with 0600 permissions and bounded history", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-state-"));
    const stateFile = path.join(dir, "state.json");
    const store = new FileSessionStore(stateFile);
    store.save(Array.from({ length: MAX_STORED_SESSIONS + 2 }, (_, index) => storedSession(`s${index}`)));

    const stat = await fsp.stat(stateFile);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal((await fsp.readdir(dir)).filter((file) => file.endsWith(".tmp")).length, 0);
    const sessions = store.load();
    assert.equal(sessions.length, MAX_STORED_SESSIONS);
    assert.equal(sessions.at(-1)?.events.length, MAX_STORED_EVENTS_PER_SESSION);
    assert.equal(sessions.at(-1)?.mode, "ask");
    assert.equal(sessions.at(-1)?.runtime, "copilot");
    assert.equal(sessions.at(-1)?.runtimeSessionIds?.copilot, `acp-s${MAX_STORED_SESSIONS + 1}`);
  });

  it("quarantines corrupt state and starts empty", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-state-"));
    const stateFile = path.join(dir, "state.json");
    await fsp.writeFile(stateFile, "{not-json", { mode: 0o600 });
    const sessions = new FileSessionStore(stateFile).load();
    assert.deepEqual(sessions, []);
    assert.equal(fs.existsSync(stateFile), false);
    assert.ok((await fsp.readdir(dir)).some((file) => file.startsWith("state.json.corrupt-")));
  });

  it("quarantines oversized state before parsing", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-state-"));
    const stateFile = path.join(dir, "state.json");
    await fsp.writeFile(stateFile, Buffer.alloc(MAX_STATE_FILE_BYTES + 1, "x"), { mode: 0o600 });
    assert.deepEqual(new FileSessionStore(stateFile).load(), []);
    assert.equal(fs.existsSync(stateFile), false);
    assert.ok((await fsp.readdir(dir)).some((file) => file.startsWith("state.json.corrupt-")));
  });

  it("trims saved state to stay loadable under the byte cap", async () => {
    const oversized = storedSession("huge");
    oversized.events = Array.from({ length: 20 }, (_, index) => ({
      seq: index + 1,
      sessionId: "huge",
      emittedAt: "2026-07-13T00:00:01.000Z",
      type: "tool.output_delta",
      payload: { toolCallId: "tool", text: "x".repeat(400_000) },
    }));
    const body = serializeBoundedState([oversized]);
    assert.ok(Buffer.byteLength(body, "utf8") <= MAX_STATE_FILE_BYTES);

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-state-"));
    const stateFile = path.join(dir, "state.json");
    new FileSessionStore(stateFile).save([oversized]);
    const stat = await fsp.stat(stateFile);
    assert.ok(stat.size <= MAX_STATE_FILE_BYTES);
    assert.ok(new FileSessionStore(stateFile).load().length <= 1);
  });

  it("persists a bounded per-session prompt queue", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-state-"));
    const stateFile = path.join(dir, "state.json");
    const queued = storedSession("queued");
    queued.promptQueue = Array.from({ length: MAX_QUEUED_PROMPTS_PER_SESSION + 2 }, (_, index) => ({
      queueId: `q${index}`,
      text: `queued message ${index}`,
      mode: index % 2 === 0 ? "ask" : "plan",
      createdAt: "2026-07-16T00:00:00.000Z",
    }));
    new FileSessionStore(stateFile).save([queued]);

    const restored = new FileSessionStore(stateFile).load()[0];
    assert.equal(restored.promptQueue?.length, MAX_QUEUED_PROMPTS_PER_SESSION);
    assert.equal(restored.promptQueue?.[0]?.queueId, "q2");
    assert.equal(restored.promptQueue?.at(-1)?.queueId, `q${MAX_QUEUED_PROMPTS_PER_SESSION + 1}`);
  });

  it("persists optional session names and pinned state", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-state-"));
    const stateFile = path.join(dir, "state.json");
    const named = { ...storedSession("named"), name: "Release follow-up", pinned: true };
    new FileSessionStore(stateFile).save([named]);

    const restored = new FileSessionStore(stateFile).load()[0];
    assert.equal(restored.name, "Release follow-up");
    assert.equal(restored.pinned, true);
  });

  it("persists independent native ids for all 7 official agent runtimes", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-agent-ids-"));
    const stateFile = path.join(dir, "state.json");
    const runtimeSessionIds = {
      copilot: "copilot-native",
      claude: "claude-native",
      codex: "codex-thread-1",
      "byok-openai": "byok-openai-1",
      "byok-anthropic": "byok-anthropic-1",
      ollama: "ollama-1",
      mlx: "mlx-1",
    };
    const handedOff: StoredSession = {
      ...storedSession("handoff"),
      runtime: "codex",
      runtimeSessionIds,
      contextTransferPending: true,
    };
    new FileSessionStore(stateFile).save([handedOff]);

    const restored = new FileSessionStore(stateFile).load()[0];
    assert.equal(restored.runtime, "codex");
    assert.deepEqual(restored.runtimeSessionIds, runtimeSessionIds);
    assert.equal(restored.contextTransferPending, true);
  });
});

describe("SqliteSessionStore", () => {
  it("stores session metadata and a paged WAL event journal with private permissions", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-sqlite-"));
    const databaseFile = path.join(dir, "desk.sqlite3");
    const stored = storedSession("sqlite");
    const store = new SqliteSessionStore(databaseFile);
    store.save([stored]);

    for (const candidate of [databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`]) {
      const stat = await fsp.stat(candidate);
      assert.equal(stat.mode & 0o777, 0o600, `${path.basename(candidate)} must stay private`);
    }
    assert.equal(store.load()[0]?.events.length, stored.events.length);
    const page = store.listEvents("sqlite", 20, 5);
    assert.deepEqual(page.events.map((event) => event.seq), [15, 16, 17, 18, 19]);
    assert.equal(page.hasMore, true);
    store.close();

    const reopened = new SqliteSessionStore(databaseFile);
    assert.equal(reopened.load()[0]?.sessionId, "sqlite");
    reopened.close();
  });

  it("migrates the bounded legacy JSON state exactly once", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-sqlite-migrate-"));
    const legacyFile = path.join(dir, "desk-state.json");
    const databaseFile = path.join(dir, "desk.sqlite3");
    new FileSessionStore(legacyFile).save([storedSession("legacy")]);

    const store = new SqliteSessionStore(databaseFile, legacyFile);
    assert.equal(store.load()[0]?.sessionId, "legacy");
    assert.equal(fs.existsSync(legacyFile), false);
    assert.ok((await fsp.readdir(dir)).some((file) => file.startsWith("desk-state.json.migrated-")));
    store.close();

    const reopened = new SqliteSessionStore(databaseFile, legacyFile);
    assert.equal(reopened.load().length, 1);
    reopened.close();
  });

  it("persists and removes encrypted Web Push subscription records", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-sqlite-push-"));
    const databaseFile = path.join(dir, "desk.sqlite3");
    const store = new SqliteSessionStore(databaseFile);
    store.savePushSubscription({
      endpoint: "https://push.example.test/subscription-1",
      expirationTime: null,
      keys: { p256dh: "p".repeat(64), auth: "a".repeat(24) },
      githubId: 123,
      createdAt: "2026-07-19T00:00:00.000Z",
      updatedAt: "2026-07-19T00:00:00.000Z",
    });
    store.close();

    const reopened = new SqliteSessionStore(databaseFile);
    assert.equal(reopened.listPushSubscriptions()[0]?.githubId, 123);
    reopened.deletePushSubscription("https://push.example.test/subscription-1");
    assert.deepEqual(reopened.listPushSubscriptions(), []);
    reopened.close();
  });

  it("persists project memory separately from session history", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "desk-sqlite-memory-"));
    const databaseFile = path.join(dir, "desk.sqlite3");
    const store = new SqliteSessionStore(databaseFile);
    store.saveProjectMemory({
      memoryId: "memory-1",
      projectRoot: "/workspace/project",
      text: "Use the public API boundary.",
      createdAt: "2026-07-22T00:00:00.000Z",
      updatedAt: "2026-07-22T00:00:00.000Z",
    });
    store.close();

    const reopened = new SqliteSessionStore(databaseFile);
    assert.equal(reopened.listProjectMemory("/workspace/project")[0]?.text, "Use the public API boundary.");
    assert.equal(reopened.deleteProjectMemory("/workspace/other", "memory-1"), false);
    assert.equal(reopened.deleteProjectMemory("/workspace/project", "memory-1"), true);
    assert.deepEqual(reopened.listProjectMemory("/workspace/project"), []);
    reopened.close();
  });
});

describe("MemorySessionStore project memory", () => {
  it("keeps notes scoped by project root", () => {
    const store = new MemorySessionStore();
    store.saveProjectMemory({
      memoryId: "memory-1",
      projectRoot: "/workspace/one",
      text: "Keep this note.",
      createdAt: "2026-07-22T00:00:00.000Z",
      updatedAt: "2026-07-22T00:00:00.000Z",
    });
    assert.equal(store.listProjectMemory("/workspace/one").length, 1);
    assert.equal(store.listProjectMemory("/workspace/two").length, 0);
  });
});

function storedSession(sessionId: string): StoredSession {
  return {
    sessionId,
    projectRoot: "/workspace/project",
    status: "completed",
    settings: { model: "claude-sonnet-4.5", reasoningEffort: "max", longContext: true, permissionMode: "ask" },
    createdAt: "2026-07-13T00:00:00.000Z",
    updatedAt: "2026-07-13T00:00:01.000Z",
    acpSessionId: `acp-${sessionId}`,
    events: Array.from({ length: MAX_STORED_EVENTS_PER_SESSION + 2 }, (_, index) => ({
      seq: index + 1,
      sessionId,
      emittedAt: "2026-07-13T00:00:01.000Z",
      type: "timeline.user_message",
      payload: { text: "hello" },
    })),
  };
}
