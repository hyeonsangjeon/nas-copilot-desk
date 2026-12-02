import assert from "node:assert/strict";
import test from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import {
  createCopilotRuntimeManager,
  parseCopilotVersion,
  type CopilotRuntimeCommandRunner,
} from "./copilot-runtime.js";

test("parseCopilotVersion reads CLI and npm version output", () => {
  assert.equal(parseCopilotVersion("GitHub Copilot CLI 1.0.75."), "1.0.75");
  assert.equal(parseCopilotVersion("v1.0.76-prerelease.2"), "1.0.76-prerelease.2");
  assert.throws(
    () => parseCopilotVersion("unknown"),
    (error) => error instanceof ClientSafeError && error.code === "copilot_version_unreadable",
  );
});

test("runtime status compares installed and stable versions", async () => {
  const calls: string[] = [];
  const runner: CopilotRuntimeCommandRunner = async (executable, args) => {
    calls.push(`${executable} ${args.join(" ")}`);
    return executable === "npm" ? "1.0.75\n" : "GitHub Copilot CLI 1.0.71.\n";
  };
  const manager = createCopilotRuntimeManager("copilot", runner, () => new Date("2026-07-25T12:00:00.000Z"));

  assert.deepEqual(await manager.status(true), {
    currentVersion: "1.0.71",
    latestVersion: "1.0.75",
    updateAvailable: true,
    channel: "stable",
    checkedAt: "2026-07-25T12:00:00.000Z",
  });
  assert.deepEqual(calls, [
    "copilot --version",
    "npm view @github/copilot version",
  ]);
});

test("runtime update installs the stable package in the writable shared runtime and verifies activation", async () => {
  let currentVersion = "1.0.71";
  const calls: string[] = [];
  const runner: CopilotRuntimeCommandRunner = async (executable, args) => {
    calls.push(`${executable} ${args.join(" ")}`);
    if (executable === "npm" && args[0] === "view") return "1.0.75";
    if (executable === "npm" && args[0] === "install") {
      currentVersion = "1.0.75";
      return "added 1 package";
    }
    if (args[0] === "--version") return `GitHub Copilot CLI ${currentVersion}.`;
    throw new Error("Unexpected command");
  };
  const manager = createCopilotRuntimeManager("copilot", runner, () => new Date(), {
    installPrefix: "/home/desk/.local/share/nas-copilot-desk/copilot-cli",
  });

  const result = await manager.update();

  assert.equal(result.currentVersion, "1.0.75");
  assert.equal(result.latestVersion, "1.0.75");
  assert.equal(result.updateAvailable, false);
  assert.ok(calls.includes(
    "npm install --prefix /home/desk/.local/share/nas-copilot-desk/copilot-cli --no-audit --no-fund --omit=dev @github/copilot@1.0.75",
  ));
});

test("runtime update is a no-op when the installed release is current", async () => {
  const calls: string[] = [];
  const runner: CopilotRuntimeCommandRunner = async (executable, args) => {
    calls.push(`${executable} ${args.join(" ")}`);
    return executable === "npm" ? "1.0.75" : "GitHub Copilot CLI 1.0.75.";
  };
  const manager = createCopilotRuntimeManager("copilot", runner);

  const result = await manager.update();

  assert.equal(result.updateAvailable, false);
  assert.equal(calls.some((call) => call.startsWith("npm install ")), false);
});
