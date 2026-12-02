import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ClientSafeError, redactForClient } from "@nas-copilot-desk/core";

const execFileAsync = promisify(execFile);
const PLUGIN_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const PLUGIN_OUTPUT_LIMIT_BYTES = 1024 * 1024;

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

export interface CopilotPluginManager {
  list(): Promise<CopilotPluginInventory>;
  install(source: unknown): Promise<CopilotPluginInventory>;
  update(name: unknown): Promise<CopilotPluginInventory>;
  updateAll(): Promise<CopilotPluginInventory>;
  uninstall(name: unknown): Promise<CopilotPluginInventory>;
}

export interface PluginCommandRunner {
  (args: string[]): Promise<string>;
}

export function createCopilotPluginManager(
  executable: string,
  commandRunner: PluginCommandRunner = createPluginCommandRunner(executable),
): CopilotPluginManager {
  let mutationInFlight: Promise<CopilotPluginInventory> | undefined;

  const inventory = async (): Promise<CopilotPluginInventory> => {
    const [output, skillOutput, mcpOutput] = await Promise.all([
      commandRunner(["plugin", "list"]),
      commandRunner(["skill", "list", "--json"]),
      commandRunner(["mcp", "list", "--json"]),
    ]);
    return {
      plugins: parsePluginList(output),
      skills: parseSkillList(skillOutput),
      mcpServers: parseMcpList(mcpOutput),
      output: redactForClient(output).trim(),
      refreshedAt: new Date().toISOString(),
    };
  };

  const mutate = (args: string[]): Promise<CopilotPluginInventory> => {
    if (mutationInFlight) {
      throw new ClientSafeError(409, "plugin_operation_in_progress", "Another plugin operation is still running.");
    }
    mutationInFlight = commandRunner(args)
      .then(() => inventory())
      .finally(() => { mutationInFlight = undefined; });
    return mutationInFlight;
  };

  return {
    list: inventory,
    install(source) {
      return mutate(["plugin", "install", validatePluginSource(source)]);
    },
    update(name) {
      return mutate(["plugin", "update", validatePluginName(name)]);
    },
    updateAll() {
      return mutate(["plugin", "update", "--all"]);
    },
    uninstall(name) {
      return mutate(["plugin", "uninstall", validatePluginName(name)]);
    },
  };
}

export function validatePluginSource(input: unknown): string {
  if (typeof input !== "string") {
    throw new ClientSafeError(400, "invalid_plugin_source", "Plugin source must be text.");
  }
  const source = input.trim();
  if (source.length === 0 || source.length > 300) {
    throw new ClientSafeError(400, "invalid_plugin_source", "Plugin source must be between 1 and 300 characters.");
  }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/.test(source)) return source;
  const shorthand = source.match(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?::([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*))?$/);
  if (shorthand && (!shorthand[1] || shorthand[1].split("/").every((segment) => segment !== "." && segment !== ".."))) {
    return source;
  }

  try {
    const url = new URL(source);
    if (
      url.protocol === "https:"
      && url.hostname.toLowerCase() === "github.com"
      && /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\.git)?\/?$/.test(url.pathname)
      && !url.username
      && !url.password
      && !url.search
      && !url.hash
    ) {
      return url.toString();
    }
  } catch {
    // Report one stable client-safe error below.
  }
  throw new ClientSafeError(
    400,
    "invalid_plugin_source",
    "Use plugin@marketplace, owner/repo[:path], or an HTTPS github.com repository URL.",
  );
}

export function validatePluginName(input: unknown): string {
  if (typeof input !== "string") {
    throw new ClientSafeError(400, "invalid_plugin_name", "Plugin name must be text.");
  }
  const name = input.trim();
  if (!/^[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/.test(name) || name.length > 160) {
    throw new ClientSafeError(400, "invalid_plugin_name", "Plugin name is not valid.");
  }
  return name;
}

export function parsePluginList(raw: string): CopilotPluginView[] {
  const output = stripAnsi(raw);
  if (/\bNo plugins installed\b/i.test(output)) return [];
  const plugins: CopilotPluginView[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(installed plugins|name\s+version|use ['"]copilot)/i.test(line)) continue;
    const match = line.match(/^(?:[-*✓✔●]\s*)?([A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?)(?:\s{2,}|\s+-\s+|\s+v?\d)(.*)$/i);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    plugins.push({ name: match[1], detail: line });
  }
  return plugins;
}

export function parseSkillList(raw: string): CopilotSkillView[] {
  try {
    const value = JSON.parse(stripAnsi(raw)) as unknown;
    if (!Array.isArray(value)) return [];
    return value.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const skill = item as Record<string, unknown>;
      if (typeof skill.name !== "string" || !skill.name.trim()) return [];
      return [{
        name: redactForClient(skill.name.trim()).slice(0, 160),
        description: typeof skill.description === "string"
          ? redactForClient(skill.description.trim()).slice(0, 600)
          : "No description provided.",
        source: typeof skill.source === "string" ? redactForClient(skill.source.trim()).slice(0, 80) : "unknown",
        enabled: skill.enabled !== false,
      }];
    });
  } catch {
    return [];
  }
}

export function parseMcpList(raw: string): CopilotMcpServerView[] {
  try {
    const value = JSON.parse(stripAnsi(raw)) as { mcpServers?: unknown };
    if (!value.mcpServers || typeof value.mcpServers !== "object" || Array.isArray(value.mcpServers)) return [];
    return Object.entries(value.mcpServers as Record<string, unknown>).map(([name, config]) => {
      const record = config && typeof config === "object" && !Array.isArray(config)
        ? config as Record<string, unknown>
        : {};
      const source = typeof record.source === "string" ? record.source : "configured";
      const transport = typeof record.transport === "string"
        ? record.transport
        : typeof record.type === "string" ? record.type : typeof record.url === "string" ? "http" : "stdio";
      return {
        name: redactForClient(name).slice(0, 160),
        source: redactForClient(source).slice(0, 80),
        transport: redactForClient(transport).slice(0, 80),
      };
    });
  } catch {
    return [];
  }
}

function createPluginCommandRunner(executable: string): PluginCommandRunner {
  return async (args) => {
    try {
      const result = await execFileAsync(executable, args, {
        timeout: PLUGIN_COMMAND_TIMEOUT_MS,
        maxBuffer: PLUGIN_OUTPUT_LIMIT_BYTES,
        env: { ...process.env, NO_COLOR: "1" },
      });
      return `${result.stdout}${result.stderr}`;
    } catch (error) {
      const message = error instanceof Error ? redactForClient(error.message) : "Plugin command failed.";
      throw new ClientSafeError(502, "plugin_command_failed", message);
    }
  };
}

function stripAnsi(value: string): string {
  return value.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "");
}
