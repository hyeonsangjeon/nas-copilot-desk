import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  ClientSafeError,
  redactForClient,
  type CopilotRuntimeStatus,
} from "@nas-copilot-desk/core";

const execFileAsync = promisify(execFile);
const RUNTIME_COMMAND_TIMEOUT_MS = 15 * 60 * 1000;
const RUNTIME_OUTPUT_LIMIT_BYTES = 512 * 1024;
const LATEST_VERSION_CACHE_MS = 5 * 60 * 1000;
const COPILOT_PACKAGE = "@github/copilot";

export interface CopilotRuntimeManager {
  status(refresh?: boolean): Promise<CopilotRuntimeStatus>;
  update(): Promise<CopilotRuntimeStatus>;
}

export interface CopilotRuntimeCommandRunner {
  (executable: string, args: string[]): Promise<string>;
}

export interface CopilotRuntimeInstallOptions {
  npmExecutable?: string;
  installPrefix?: string;
}

export function createCopilotRuntimeManager(
  copilotExecutable: string,
  commandRunner: CopilotRuntimeCommandRunner = createRuntimeCommandRunner(),
  now: () => Date = () => new Date(),
  installOptions: CopilotRuntimeInstallOptions = {},
): CopilotRuntimeManager {
  const npmExecutable = installOptions.npmExecutable ?? "npm";
  const installPrefix = installOptions.installPrefix
    ?? path.join(os.homedir(), ".local", "share", "nas-copilot-desk", "copilot-cli");
  let latestCache: { version: string; expiresAt: number } | undefined;
  let updateInFlight: Promise<CopilotRuntimeStatus> | undefined;

  const latestVersion = async (refresh: boolean): Promise<string> => {
    const timestamp = now().getTime();
    if (!refresh && latestCache && latestCache.expiresAt > timestamp) return latestCache.version;
    const version = parseCopilotVersion(
      await commandRunner(npmExecutable, ["view", COPILOT_PACKAGE, "version"]),
      "latest Copilot release",
    );
    latestCache = { version, expiresAt: timestamp + LATEST_VERSION_CACHE_MS };
    return version;
  };

  const status = async (refresh = false): Promise<CopilotRuntimeStatus> => {
    const [currentVersion, latest] = await Promise.all([
      commandRunner(copilotExecutable, ["--version"])
        .then((output) => parseCopilotVersion(output, "installed Copilot CLI")),
      latestVersion(refresh),
    ]);
    return {
      currentVersion,
      latestVersion: latest,
      updateAvailable: currentVersion !== latest,
      channel: "stable",
      checkedAt: now().toISOString(),
    };
  };

  return {
    status,
    update() {
      if (updateInFlight) {
        throw new ClientSafeError(409, "copilot_update_in_progress", "A Copilot CLI update is already running.");
      }
      updateInFlight = status(true)
        .then(async (before) => {
          if (!before.updateAvailable) return before;
          await commandRunner(npmExecutable, [
            "install",
            "--prefix",
            installPrefix,
            "--no-audit",
            "--no-fund",
            "--omit=dev",
            `${COPILOT_PACKAGE}@${before.latestVersion}`,
          ]);
          latestCache = undefined;
          const after = await status(true);
          if (after.currentVersion === before.currentVersion && after.updateAvailable) {
            throw new ClientSafeError(
              502,
              "copilot_update_not_activated",
              "Copilot downloaded an update, but the new version did not activate.",
            );
          }
          return after;
        })
        .finally(() => {
          updateInFlight = undefined;
        });
      return updateInFlight;
    },
  };
}

export function parseCopilotVersion(output: string, label = "Copilot CLI"): string {
  const match = output.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  if (!match) {
    throw new ClientSafeError(502, "copilot_version_unreadable", `${label} version could not be read.`);
  }
  return match[1];
}

function createRuntimeCommandRunner(): CopilotRuntimeCommandRunner {
  return async (executable, args) => {
    try {
      const result = await execFileAsync(executable, args, {
        encoding: "utf8",
        timeout: RUNTIME_COMMAND_TIMEOUT_MS,
        maxBuffer: RUNTIME_OUTPUT_LIMIT_BYTES,
        env: {
          ...process.env,
          NO_COLOR: "1",
        },
      });
      return `${result.stdout}${result.stderr}`;
    } catch (error) {
      if (error instanceof ClientSafeError) throw error;
      const message = error instanceof Error
        ? redactForClient(error.message)
        : "Copilot runtime command failed.";
      throw new ClientSafeError(502, "copilot_runtime_command_failed", message);
    }
  };
}
