import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createCopilotPluginManager,
  parseMcpList,
  parsePluginList,
  parseSkillList,
  validatePluginName,
  validatePluginSource,
} from "./plugins.js";

describe("Copilot plugin manager", () => {
  it("accepts fixed marketplace and GitHub source shapes", () => {
    assert.equal(validatePluginSource("spark@copilot-plugins"), "spark@copilot-plugins");
    assert.equal(validatePluginSource("owner/repo:plugins/example"), "owner/repo:plugins/example");
    assert.equal(validatePluginSource("https://github.com/owner/repo.git"), "https://github.com/owner/repo.git");
    assert.throws(() => validatePluginSource("https://example.com/plugin.git"), /github.com/);
    assert.throws(() => validatePluginSource("owner/repo; touch /tmp/nope"), /github.com/);
    assert.throws(() => validatePluginSource("owner/repo:../../tmp"), /github.com/);
  });

  it("parses redacted Skills and MCP JSON inventories", () => {
    assert.deepEqual(parseSkillList(JSON.stringify([{
      name: "review-skill",
      description: "Review a worktree.",
      source: "workspace",
      path: "/private/path/not-returned",
      enabled: true,
    }])), [{ name: "review-skill", description: "Review a worktree.", source: "workspace", enabled: true }]);
    assert.deepEqual(parseMcpList(JSON.stringify({
      mcpServers: {
        github: { source: "user", type: "http", url: "https://example.test/?token=not-returned" },
      },
    })), [{ name: "github", source: "user", transport: "http" }]);
  });

  it("validates installed plugin names without shell syntax", () => {
    assert.equal(validatePluginName("spark@copilot-plugins"), "spark@copilot-plugins");
    assert.throws(() => validatePluginName("spark --all"), /not valid/);
  });

  it("parses empty and tabular plugin list output", () => {
    assert.deepEqual(parsePluginList("No plugins installed.\n"), []);
    assert.deepEqual(
      parsePluginList("Installed plugins\n\nspark@copilot-plugins  1.2.0  enabled\nreview-kit  v0.4.0\n"),
      [
        { name: "spark@copilot-plugins", detail: "spark@copilot-plugins  1.2.0  enabled" },
        { name: "review-kit", detail: "review-kit  v0.4.0" },
      ],
    );
  });

  it("uses fixed argv for install, update, uninstall, and refresh", async () => {
    const calls: string[][] = [];
    const manager = createCopilotPluginManager("copilot", async (args) => {
      calls.push(args);
      if (args[0] === "skill") return "[]";
      if (args[0] === "mcp") return '{"mcpServers":{}}';
      return args[1] === "list" ? "No plugins installed.\n" : "ok\n";
    });
    await manager.install("owner/repo");
    await manager.update("review-kit");
    await manager.uninstall("review-kit");
    await manager.updateAll();
    assert.deepEqual(calls, [
      ["plugin", "install", "owner/repo"], ["plugin", "list"], ["skill", "list", "--json"], ["mcp", "list", "--json"],
      ["plugin", "update", "review-kit"], ["plugin", "list"], ["skill", "list", "--json"], ["mcp", "list", "--json"],
      ["plugin", "uninstall", "review-kit"], ["plugin", "list"], ["skill", "list", "--json"], ["mcp", "list", "--json"],
      ["plugin", "update", "--all"], ["plugin", "list"], ["skill", "list", "--json"], ["mcp", "list", "--json"],
    ]);
  });
});
