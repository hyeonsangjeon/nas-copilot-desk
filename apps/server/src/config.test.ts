import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import { loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("rejects non-loopback bind even when a secret is set", () => {
    assert.throws(
      () =>
        loadConfig({
          DESK_HOST: "0.0.0.0",
          DESK_SESSION_SECRET: "not-used-yet",
          DESK_PROJECT_ROOTS: "/workspace/project",
        }),
      (error) =>
        error instanceof ClientSafeError &&
        error.code === "unsafe_bind_rejected" &&
        error.message.includes("loopback"),
    );
  });

  it("requires an explicit loopback-only local development auth bypass", () => {
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: "test",
          DESK_AUTH_MODE: "local-dev",
          DESK_HOST: "127.0.0.1",
        }),
      (error) => error instanceof ClientSafeError && error.code === "local_dev_auth_flag_required",
    );

    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: "test",
          DESK_AUTH_MODE: "local-dev",
          DESK_LOCAL_DEV_AUTH_BYPASS: "1",
          DESK_HOST: "127.0.0.1",
          DESK_PUBLIC_ORIGIN: "https://desk.example.test",
        }),
      (error) => error instanceof ClientSafeError && error.code === "local_dev_origin_rejected",
    );
  });

  it("fails closed when production auth configuration is incomplete", () => {
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: "test",
          DESK_HOST: "127.0.0.1",
          DESK_PUBLIC_ORIGIN: "https://desk.example.test",
        }),
      (error) => error instanceof ClientSafeError && error.code === "missing_github_client_id",
    );
  });

  it("rejects invalid GitHub IDs and timeout values", () => {
    assert.throws(
      () =>
        loadConfig({
          ...prodEnv(),
          DESK_ALLOWED_GITHUB_USER_IDS: "123,bad",
        }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_numeric_allowlist",
    );

    assert.throws(
      () =>
        loadConfig({
          ...prodEnv(),
          DESK_SESSION_IDLE_MS: "0",
        }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_session_idle_ms",
    );

    assert.throws(
      () =>
        loadConfig({
          ...prodEnv(),
          DESK_PROMPT_TIMEOUT_MS: "not-a-number",
        }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_prompt_timeout_ms",
    );

    assert.throws(
      () => loadConfig({ ...prodEnv(), DESK_COPILOT_RESUME_TIMEOUT_MS: "0" }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_copilot_resume_timeout_ms",
    );
  });

  it("allows a full-day prompt by default", () => {
    const config = loadConfig(prodEnv());
    assert.equal(config.promptTimeoutMs, 24 * 60 * 60 * 1000);
    assert.equal(config.maxConcurrentSessions, 3);
    assert.equal(config.copilotResumeTimeoutMs, 60_000);
    assert.equal(config.alwaysApproveGitPush, true);
    assert.equal(config.codexExecutable, "codex");
    assert.equal(config.worktreeRoot, "/workspace/.desk-worktrees");
  });

  it("parses git push firewall flag and validates official adapter configs and URLs", () => {
    const disabledPush = loadConfig({ ...prodEnv(), DESK_ALWAYS_APPROVE_GIT_PUSH: "false" });
    assert.equal(disabledPush.alwaysApproveGitPush, false);
    assert.throws(
      () => loadConfig({ ...prodEnv(), DESK_ALWAYS_APPROVE_GIT_PUSH: "maybe" }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_always_approve_git_push",
    );

    const configured = loadConfig({
      ...prodEnv(),
      CODEX_CLI_PATH: "/usr/local/bin/codex",
      ANTHROPIC_API_KEY: "test-claude-key",
      OPENAI_API_KEY: "test-codex-key",
      DESK_OPENAI_API_KEY: "test-byok-openai",
      DESK_OPENAI_BASE_URL: "https://api.openai.com/v1/",
      DESK_OPENAI_MODELS: "gpt-5, gpt-4o",
      DESK_ANTHROPIC_API_KEY: "test-byok-anthropic",
      DESK_ANTHROPIC_BASE_URL: "https://api.anthropic.com/",
      DESK_ANTHROPIC_MODELS: "claude-sonnet-4-5",
      DESK_OLLAMA_ENABLED: "1",
      DESK_OLLAMA_MODELS: "qwen2.5-coder:32b",
      DESK_MLX_BASE_URL: "http://127.0.0.1:8080/v1/",
    });
    assert.equal(configured.codexExecutable, "/usr/local/bin/codex");
    assert.equal(configured.claudeApiKey, "test-claude-key");
    assert.equal(configured.codexApiKey, "test-codex-key");
    assert.deepEqual(configured.byokOpenAi, {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "test-byok-openai",
      models: ["gpt-5", "gpt-4o"],
    });
    assert.deepEqual(configured.byokAnthropic, {
      baseUrl: "https://api.anthropic.com",
      apiKey: "test-byok-anthropic",
      models: ["claude-sonnet-4-5"],
    });
    assert.deepEqual(configured.ollama, {
      enabled: true,
      baseUrl: "http://127.0.0.1:11434",
      models: ["qwen2.5-coder:32b"],
      allowPrivateHosts: false,
    });
    assert.deepEqual(configured.mlx, {
      enabled: true,
      baseUrl: "http://127.0.0.1:8080/v1",
      models: [],
      allowPrivateHosts: false,
    });

    // Reject insecure HTTP BYOK URL
    assert.throws(
      () => loadConfig({
        ...prodEnv(),
        DESK_OPENAI_API_KEY: "test-byok-openai",
        DESK_OPENAI_BASE_URL: "http://api.openai.com/v1",
      }),
      (error) => error instanceof ClientSafeError && error.code === "unsupported_endpoint_protocol",
    );

    // Reject credentialed BYOK URL
    assert.throws(
      () => loadConfig({
        ...prodEnv(),
        DESK_ANTHROPIC_API_KEY: "test-byok-anthropic",
        DESK_ANTHROPIC_BASE_URL: "https://user:pass@api.anthropic.com",
      }),
      (error) => error instanceof ClientSafeError && error.code === "endpoint_credentials_rejected",
    );

    // Reject non-loopback local LLM URL without explicit opt-in
    assert.throws(
      () => loadConfig({
        ...prodEnv(),
        DESK_OLLAMA_BASE_URL: "http://192.168.1.50:11434",
      }),
      (error) => error instanceof ClientSafeError && error.code === "ssrf_local_loopback_required",
    );

    // Allow private LAN local LLM only with explicit opt-in, while still rejecting metadata IP
    const lanOllama = loadConfig({
      ...prodEnv(),
      DESK_OLLAMA_BASE_URL: "http://192.168.1.50:11434",
      DESK_LOCAL_LLM_ALLOW_PRIVATE_HOSTS: "1",
    });
    assert.equal(lanOllama.ollama?.allowPrivateHosts, true);
    assert.throws(
      () => loadConfig({
        ...prodEnv(),
        DESK_OLLAMA_BASE_URL: "http://169.254.169.254:11434",
        DESK_LOCAL_LLM_ALLOW_PRIVATE_HOSTS: "1",
      }),
      (error) => error instanceof ClientSafeError && error.code === "ssrf_blocked_ip_rejected",
    );
  });

  it("validates and allows disabling the managed worktree root", () => {
    assert.equal(loadConfig({ ...prodEnv(), DESK_AUTO_WORKTREES: "0" }).worktreeRoot, undefined);
    assert.equal(
      loadConfig({ ...prodEnv(), DESK_WORKTREE_ROOT: "/workspace/desk-worktrees" }).worktreeRoot,
      "/workspace/desk-worktrees",
    );
    assert.throws(
      () => loadConfig({ ...prodEnv(), DESK_WORKTREE_ROOT: "relative/worktrees" }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_worktree_root",
    );
    assert.throws(
      () => loadConfig({ ...prodEnv(), DESK_AUTO_WORKTREES: "yes" }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_auto_worktrees",
    );
  });

  it("validates the concurrent session limit", () => {
    assert.throws(
      () => loadConfig({ ...prodEnv(), DESK_MAX_CONCURRENT_SESSIONS: "0" }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_max_concurrent_sessions",
    );
    assert.equal(loadConfig({ ...prodEnv(), DESK_MAX_CONCURRENT_SESSIONS: "5" }).maxConcurrentSessions, 5);
  });

  it("requires an isolated preview origin and validates the port allowlist", () => {
    const configured = loadConfig({
      ...prodEnv(),
      DESK_PREVIEW_ORIGIN: "https://desk.example.test:8443",
      DESK_PREVIEW_PORTS: "5173,8080,5173",
    });
    assert.equal(configured.previewOrigin, "https://desk.example.test:8443");
    assert.deepEqual(configured.previewPorts, [5173, 8080]);
    assert.throws(
      () => loadConfig({ ...prodEnv(), DESK_PREVIEW_ORIGIN: "https://desk.example.test" }),
      (error) => error instanceof ClientSafeError && error.code === "preview_origin_not_isolated",
    );
    assert.throws(
      () => loadConfig({ ...prodEnv(), DESK_PREVIEW_ORIGIN: "http://desk.example.test:8443" }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_preview_origin",
    );
    assert.throws(
      () => loadConfig({ ...prodEnv(), DESK_PREVIEW_PORTS: "8080,70000" }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_preview_ports",
    );
  });

  it("enables Web Push only with a complete VAPID key set", () => {
    const config = loadConfig({
      ...prodEnv(),
      DESK_VAPID_SUBJECT: "mailto:owner@example.test",
      DESK_VAPID_PUBLIC_KEY: "p".repeat(80),
      DESK_VAPID_PRIVATE_KEY: "s".repeat(40),
    });
    assert.equal(config.push?.subject, "mailto:owner@example.test");
    assert.throws(
      () => loadConfig({ ...prodEnv(), DESK_VAPID_PUBLIC_KEY: "p".repeat(80) }),
      (error) => error instanceof ClientSafeError && error.code === "incomplete_vapid_config",
    );
    assert.throws(
      () => loadConfig({
        ...prodEnv(),
        DESK_VAPID_SUBJECT: "owner@example.test",
        DESK_VAPID_PUBLIC_KEY: "p".repeat(80),
        DESK_VAPID_PRIVATE_KEY: "s".repeat(40),
      }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_vapid_subject",
    );
  });

  it("requires DESK_UNIX_SOCKET to be an absolute path", () => {
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: "test",
          DESK_AUTH_MODE: "local-dev",
          DESK_LOCAL_DEV_AUTH_BYPASS: "1",
          DESK_HOST: "127.0.0.1",
          DESK_UNIX_SOCKET: "relative/desk.sock",
        }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_unix_socket",
    );
  });

  it("derives SQLite and legacy migration files from Unix socket and otherwise stays explicit", () => {
    const withoutSocket = loadConfig({
      NODE_ENV: "test",
      DESK_AUTH_MODE: "local-dev",
      DESK_LOCAL_DEV_AUTH_BYPASS: "1",
      DESK_HOST: "127.0.0.1",
    });
    assert.equal(withoutSocket.stateFile, undefined);
    assert.equal(withoutSocket.databaseFile, undefined);

    const withSocket = loadConfig({
      NODE_ENV: "test",
      DESK_AUTH_MODE: "local-dev",
      DESK_LOCAL_DEV_AUTH_BYPASS: "1",
      DESK_HOST: "127.0.0.1",
      DESK_UNIX_SOCKET: "/var/lib/nas-copilot-desk/nas-copilot-desk.sock",
    });
    assert.equal(withSocket.stateFile, "/var/lib/nas-copilot-desk/nas-copilot-desk-state.json");
    assert.equal(withSocket.databaseFile, "/var/lib/nas-copilot-desk/nas-copilot-desk.sqlite3");

    const explicit = loadConfig({
      NODE_ENV: "test",
      DESK_AUTH_MODE: "local-dev",
      DESK_LOCAL_DEV_AUTH_BYPASS: "1",
      DESK_HOST: "127.0.0.1",
      DESK_STATE_FILE: "/tmp/desk-state.json",
    });
    assert.equal(explicit.databaseFile, "/tmp/desk-state.sqlite3");

    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: "test",
          DESK_AUTH_MODE: "local-dev",
          DESK_LOCAL_DEV_AUTH_BYPASS: "1",
          DESK_HOST: "127.0.0.1",
          DESK_STATE_FILE: "relative-state.json",
        }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_state_file",
    );

    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: "test",
          DESK_AUTH_MODE: "local-dev",
          DESK_LOCAL_DEV_AUTH_BYPASS: "1",
          DESK_HOST: "127.0.0.1",
          DESK_DATABASE_FILE: "relative-state.sqlite3",
        }),
      (error) => error instanceof ClientSafeError && error.code === "invalid_database_file",
    );
  });
});

function prodEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    DESK_HOST: "127.0.0.1",
    DESK_PUBLIC_ORIGIN: "https://desk.example.test",
    DESK_GITHUB_CLIENT_ID: "client-id",
    DESK_GITHUB_CLIENT_SECRET: "client-secret",
    DESK_SESSION_SECRET: "0123456789abcdefghijklmnopqrstuvwxyz",
    DESK_ALLOWED_GITHUB_USER_IDS: "123",
    DESK_ALLOWED_TAILSCALE_LOGINS: "allowed@example.test",
    DESK_PROJECT_ROOTS: "/workspace/project",
  };
}
