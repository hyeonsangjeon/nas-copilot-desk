import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AGENT_RUNTIME_OPTIONS,
  BYOK_ANTHROPIC_DEFAULT_MODELS,
  BYOK_OPENAI_DEFAULT_MODELS,
  CODEX_DEFAULT_MODELS,
  COPILOT_MODEL_OPTIONS,
  MLX_DEFAULT_MODELS,
  OLLAMA_DEFAULT_MODELS,
} from "@nas-copilot-desk/core";
import {
  compactWorktreePath,
  groupRuntimesByKind,
  modelsForRuntime,
  resolveApprovalRisk,
  resolveRuntimeSelection,
} from "./runtimeUi.js";
import type { AgentRuntimeAvailability } from "./types.js";

function sampleRuntimes(): AgentRuntimeAvailability[] {
  const modelsById = {
    copilot: COPILOT_MODEL_OPTIONS,
    claude: COPILOT_MODEL_OPTIONS.filter((model) => model.runtimes.includes("claude")),
    codex: CODEX_DEFAULT_MODELS,
    "byok-openai": BYOK_OPENAI_DEFAULT_MODELS,
    "byok-anthropic": BYOK_ANTHROPIC_DEFAULT_MODELS,
    ollama: OLLAMA_DEFAULT_MODELS,
    mlx: MLX_DEFAULT_MODELS,
  } as const;

  return AGENT_RUNTIME_OPTIONS.map((option) => ({
    ...option,
    available: true,
    authenticated: true,
    models: [...modelsById[option.id]],
  }));
}

describe("multi-adapter runtime UI helpers", () => {
  it("groups all 7 official adapters into CLI Agents, BYOK APIs, and Local Loopback", () => {
    const groups = groupRuntimesByKind(sampleRuntimes());
    assert.deepEqual(groups.map((group) => group.label), ["CLI Agents", "BYOK APIs", "Local Loopback"]);
    assert.deepEqual(groups[0]?.runtimes.map((item) => item.id), ["copilot", "claude", "codex"]);
    assert.deepEqual(groups[1]?.runtimes.map((item) => item.id), ["byok-openai", "byok-anthropic"]);
    assert.deepEqual(groups[2]?.runtimes.map((item) => item.id), ["ollama", "mlx"]);
  });

  it("auto-picks a compatible default model when switching runtimes on a new session", () => {
    const runtimes = sampleRuntimes();

    const toCodex = resolveRuntimeSelection({
      nextRuntime: "codex",
      currentModel: "claude-sonnet-4.5",
      hasSession: false,
      runtimes,
      fallbackModels: COPILOT_MODEL_OPTIONS,
    });
    assert.equal(toCodex.ok, true);
    if (toCodex.ok) {
      assert.equal(toCodex.modelAutoSwitched, true);
      assert.equal(toCodex.nextModel, "gpt-5-codex");
    }

    const toOllama = resolveRuntimeSelection({
      nextRuntime: "ollama",
      currentModel: "claude-sonnet-4.5",
      hasSession: false,
      runtimes,
      fallbackModels: COPILOT_MODEL_OPTIONS,
    });
    assert.equal(toOllama.ok, true);
    if (toOllama.ok) {
      assert.equal(toOllama.modelAutoSwitched, true);
      assert.equal(toOllama.nextModel, "qwen2.5-coder:32b");
    }

    const toMlx = resolveRuntimeSelection({
      nextRuntime: "mlx",
      currentModel: "claude-sonnet-4.5",
      hasSession: false,
      runtimes,
      fallbackModels: COPILOT_MODEL_OPTIONS,
    });
    assert.equal(toMlx.ok, true);
    if (toMlx.ok) {
      assert.equal(toMlx.modelAutoSwitched, true);
      assert.equal(toMlx.nextModel, "mlx-community/Qwen2.5-Coder-32B-Instruct-4bit");
    }
  });

  it("preserves strict handoff validation for existing sessions and unavailable adapters", () => {
    const runtimes = sampleRuntimes().map((item) => item.id === "mlx" ? { ...item, available: false, detail: "mlx_lm.server not running" } : item);

    const incompatibleHandoff = resolveRuntimeSelection({
      nextRuntime: "codex",
      currentModel: "claude-sonnet-4.5",
      hasSession: true,
      runtimes,
      fallbackModels: COPILOT_MODEL_OPTIONS,
    });
    assert.equal(incompatibleHandoff.ok, false);
    if (!incompatibleHandoff.ok) {
      assert.equal(incompatibleHandoff.status, 400);
      assert.match(incompatibleHandoff.message, /Codex CLI/);
    }

    const compatibleHandoff = resolveRuntimeSelection({
      nextRuntime: "claude",
      currentModel: "claude-sonnet-4.5",
      hasSession: true,
      runtimes,
      fallbackModels: COPILOT_MODEL_OPTIONS,
    });
    assert.deepEqual(compatibleHandoff, { ok: true, runtime: "claude", modelAutoSwitched: false });

    const unavailable = resolveRuntimeSelection({
      nextRuntime: "mlx",
      currentModel: "claude-sonnet-4.5",
      hasSession: false,
      runtimes,
      fallbackModels: COPILOT_MODEL_OPTIONS,
    });
    assert.equal(unavailable.ok, false);
    if (!unavailable.ok) {
      assert.equal(unavailable.status, 409);
      assert.match(unavailable.message, /mlx_lm\.server/);
    }
  });

  it("computes adapter-specific models with fallback filtering", () => {
    const runtimes = sampleRuntimes();
    const mlxModels = modelsForRuntime("mlx", runtimes, COPILOT_MODEL_OPTIONS);
    assert.deepEqual(mlxModels.map((item) => item.id), MLX_DEFAULT_MODELS.map((item) => item.id));

    const withoutAdapterModels = runtimes.map((item) => ({ ...item, models: undefined }));
    const claudeFallback = modelsForRuntime("claude", withoutAdapterModels, COPILOT_MODEL_OPTIONS);
    assert.ok(claudeFallback.length > 0);
    assert.ok(claudeFallback.every((item) => item.id.startsWith("claude-")));
  });
});

describe("pre-execution approval firewall UI helpers", () => {
  it("falls back to classifyApprovalRisk when backend risk metadata is absent", () => {
    const gitPush = resolveApprovalRisk({
      approvalId: "a1",
      title: "Push branch",
      command: "git push origin desk/fix-auth-guard",
    });
    assert.equal(gitPush.level, "high");
    assert.equal(gitPush.category, "git_push");
    assert.equal(gitPush.label, "GIT PUSH");
    assert.equal(gitPush.isGitPush, true);

    const destructive = resolveApprovalRisk({
      approvalId: "a2",
      title: "Clean workspace",
      command: "rm -rf ./dist",
    });
    assert.equal(destructive.level, "high");
    assert.equal(destructive.label, "HIGH-RISK SHELL");
    assert.equal(destructive.isGitPush, false);

    const fileWrite = resolveApprovalRisk({
      approvalId: "a3",
      title: "Write file src/config.ts",
    });
    assert.equal(fileWrite.category, "file_write");
    assert.equal(fileWrite.label, "FILE WRITE");
  });

  it("honors server-provided risk metadata and formats isolated worktree paths cleanly", () => {
    const explicit = resolveApprovalRisk({
      approvalId: "a4",
      title: "Custom policy gate",
      command: "npm run release",
      risk: "Explicit release approval required.",
      riskLevel: "high",
      riskCategory: "shell",
      riskLabel: "HIGH-RISK SHELL",
      isGitPush: false,
    });
    assert.equal(explicit.level, "high");
    assert.equal(explicit.label, "HIGH-RISK SHELL");
    assert.equal(explicit.summary, "Explicit release approval required.");

    assert.equal(
      compactWorktreePath("/workspaces/acme-api/.desk-worktrees/fix-auth-guard"),
      ".desk-worktrees/fix-auth-guard",
    );
    assert.equal(compactWorktreePath("/workspaces/acme-api"), "/workspaces/acme-api");
  });
});
