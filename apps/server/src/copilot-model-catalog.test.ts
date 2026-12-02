import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModelInfo } from "@github/copilot-sdk";
import { createCopilotModelCatalog, mapCopilotModels } from "./copilot-model-catalog.js";

function model(id: string, name = id, state: "enabled" | "disabled" | "unconfigured" = "enabled"): ModelInfo {
  return {
    id,
    name,
    capabilities: {} as ModelInfo["capabilities"],
    policy: { state, terms: "" },
  };
}

describe("Copilot model catalog", () => {
  it("maps future models and their compatible Agent harnesses", () => {
    const models = mapCopilotModels([
      {
        ...model("claude-sonnet-4.5-20250929", "Claude Sonnet 4.5 (2025-09-29)"),
        supportedReasoningEfforts: ["high", "max"],
        defaultReasoningEffort: "high",
        billing: { multiplier: 3 },
      },
      model("openai/gpt-5-turbo", "GPT-5 Turbo"),
      model("retired-model", "Retired", "disabled"),
    ]);

    assert.equal(models[0].id, "auto");
    assert.deepEqual(models.find((item) => item.id === "claude-sonnet-4.5-20250929"), {
      id: "claude-sonnet-4.5-20250929",
      label: "Claude Sonnet 4.5 (2025-09-29)",
      runtimes: ["copilot", "claude", "byok-anthropic"],
      supportedReasoningEfforts: ["high", "max"],
      defaultReasoningEffort: "high",
      premiumMultiplier: 3,
    });
    assert.deepEqual(models.find((item) => item.id === "openai/gpt-5-turbo")?.runtimes, ["copilot", "codex", "byok-openai"]);
    assert.equal(models.some((item) => item.id === "retired-model"), false);
  });

  it("caches successful GitHub Copilot model discovery", async () => {
    let calls = 0;
    const catalog = createCopilotModelCatalog({
      loader: async () => {
        calls += 1;
        return [model("claude-sonnet-4.5", "Claude Sonnet 4.5")];
      },
      now: () => new Date("2026-08-14T08:00:00.000Z"),
    });

    assert.equal((await catalog.snapshot()).source, "github-copilot");
    assert.equal((await catalog.snapshot()).models.some((item) => item.id === "claude-sonnet-4.5"), true);
    assert.equal(calls, 1);
  });

  it("keeps the last successful catalog when refresh fails", async () => {
    let fail = false;
    const catalog = createCopilotModelCatalog({
      loader: async () => {
        if (fail) throw new Error("token=secret-value refresh failed");
        return [model("claude-sonnet-4.5", "Claude Sonnet 4.5")];
      },
    });

    await catalog.snapshot();
    fail = true;
    const stale = await catalog.snapshot(true);
    assert.equal(stale.source, "github-copilot");
    assert.equal(stale.stale, true);
    assert.match(stale.detail ?? "", /\[redacted\]/);
  });

  it("uses safe static choices before the first successful refresh", async () => {
    const catalog = createCopilotModelCatalog({ loader: async () => { throw new Error("offline"); } });
    const snapshot = await catalog.snapshot();
    assert.equal(snapshot.source, "fallback");
    assert.equal(snapshot.stale, true);
    assert.equal(snapshot.models.some((item) => item.id === "claude-sonnet-4.5"), true);
  });

  it("falls back promptly when Copilot model discovery stalls", async () => {
    const catalog = createCopilotModelCatalog({
      loader: () => new Promise<ModelInfo[]>(() => undefined),
      loadTimeoutMs: 10,
    });

    const startedAt = Date.now();
    const snapshot = await catalog.snapshot();
    assert.equal(snapshot.source, "fallback");
    assert.equal(snapshot.stale, true);
    assert.match(snapshot.detail ?? "", /timed out after 10ms/);
    assert.ok(Date.now() - startedAt < 500);
  });
});
