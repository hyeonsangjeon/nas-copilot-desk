import {
  CopilotClient,
  RuntimeConnection,
  type ModelInfo,
} from "@github/copilot-sdk";
import {
  COPILOT_MODEL_OPTIONS,
  runtimesForModel,
  type ModelCatalogSnapshot,
  type ReasoningEffort,
  type SessionModelOption,
} from "@nas-copilot-desk/core";

const DEFAULT_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_LOAD_TIMEOUT_MS = 8_000;
const SUPPORTED_REASONING_EFFORTS = new Set<ReasoningEffort>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const PREFERRED_MODELS = ["claude-sonnet-4.5", "gpt-5-codex"];

export interface CopilotModelCatalog {
  snapshot(refresh?: boolean): Promise<ModelCatalogSnapshot>;
}

export type CopilotModelLoader = () => Promise<ModelInfo[]>;

export interface CopilotModelCatalogOptions {
  executable?: string;
  cacheMs?: number;
  loadTimeoutMs?: number;
  now?: () => Date;
  loader?: CopilotModelLoader;
}

export function createCopilotModelCatalog(
  executableOrOptions: string | CopilotModelCatalogOptions = "copilot",
): CopilotModelCatalog {
  const options = typeof executableOrOptions === "string"
    ? { executable: executableOrOptions }
    : executableOrOptions;
  const now = options.now ?? (() => new Date());
  const cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS;
  const loadTimeoutMs = options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;
  const loader = options.loader
    ? () => withTimeout(options.loader!(), loadTimeoutMs)
    : createCopilotModelLoader(options.executable ?? "copilot", loadTimeoutMs);
  let cached: ModelCatalogSnapshot | undefined;
  let loading: Promise<ModelCatalogSnapshot> | undefined;

  const load = async (): Promise<ModelCatalogSnapshot> => {
    try {
      const models = mapCopilotModels(await loader());
      if (models.length === 0) throw new Error("GitHub Copilot returned no enabled models.");
      cached = {
        models,
        source: "github-copilot",
        refreshedAt: now().toISOString(),
        stale: false,
      };
      return cached;
    } catch (error) {
      const detail = safeCatalogError(error);
      if (cached?.source === "github-copilot") {
        cached = { ...cached, stale: true, detail };
        return cached;
      }
      cached = {
        models: structuredClone(COPILOT_MODEL_OPTIONS),
        source: "fallback",
        refreshedAt: now().toISOString(),
        stale: true,
        detail,
      };
      return cached;
    }
  };

  return {
    async snapshot(refresh = false) {
      if (
        !refresh
        && cached
        && now().getTime() - Date.parse(cached.refreshedAt) < cacheMs
      ) {
        return structuredClone(cached);
      }
      if (!loading) {
        loading = load().finally(() => {
          loading = undefined;
        });
      }
      return structuredClone(await loading);
    },
  };
}

export function mapCopilotModels(models: ModelInfo[]): SessionModelOption[] {
  const mapped = models
    .filter((model) => model.policy?.state !== "disabled")
    .filter((model) => Boolean(model.id.trim()))
    .map((model): SessionModelOption => {
      const supportedReasoningEfforts = model.supportedReasoningEfforts
        ?.filter((effort): effort is ReasoningEffort => SUPPORTED_REASONING_EFFORTS.has(effort));
      const defaultReasoningEffort = model.defaultReasoningEffort
        && SUPPORTED_REASONING_EFFORTS.has(model.defaultReasoningEffort)
        ? model.defaultReasoningEffort
        : undefined;
      return {
        id: model.id,
        label: model.name || model.id,
        runtimes: runtimesForModel(model.id),
        ...(supportedReasoningEfforts?.length ? { supportedReasoningEfforts } : {}),
        ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
        ...(typeof model.billing?.multiplier === "number"
          ? { premiumMultiplier: model.billing.multiplier }
          : {}),
      };
    });

  const byId = new Map(mapped.map((model) => [model.id, model]));
  if (!byId.has("auto")) {
    byId.set("auto", { id: "auto", label: "Auto", runtimes: ["copilot"] });
  }
  return [...byId.values()].sort(compareModelOptions);
}

function createCopilotModelLoader(executable: string, timeoutMs: number): CopilotModelLoader {
  return async () => {
    const client = new CopilotClient({
      connection: RuntimeConnection.forStdio({ path: executable }),
      useLoggedInUser: true,
      logLevel: "error",
    });
    let timedOut = false;
    try {
      return await withTimeout((async () => {
        await client.start();
        return await client.listModels();
      })(), timeoutMs, () => {
        timedOut = true;
        void client.forceStop().catch(() => undefined);
      });
    } finally {
      if (timedOut) {
        void client.forceStop().catch(() => undefined);
      } else {
        await withTimeout(client.stop(), 1_000, () => {
          void client.forceStop().catch(() => undefined);
        }).catch(() => undefined);
      }
    }
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error(`Copilot model discovery timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function compareModelOptions(left: SessionModelOption, right: SessionModelOption): number {
  if (left.id === "auto") return -1;
  if (right.id === "auto") return 1;
  const leftPreferred = PREFERRED_MODELS.indexOf(left.id);
  const rightPreferred = PREFERRED_MODELS.indexOf(right.id);
  if (leftPreferred >= 0 || rightPreferred >= 0) {
    if (leftPreferred < 0) return 1;
    if (rightPreferred < 0) return -1;
    return leftPreferred - rightPreferred;
  }
  return left.label.localeCompare(right.label, "en", { numeric: true });
}

function safeCatalogError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Model catalog refresh failed.";
  return message
    .replace(/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/(authorization|token|secret|password)\s*[=:]\s*\S+/gi, "$1=[redacted]")
    .slice(0, 240);
}
