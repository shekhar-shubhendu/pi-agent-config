/**
 * LiteLLM provider for Pi.
 *
 * Registers a `litellm` provider from a LiteLLM gateway and keeps its model
 * catalog in `~/.pi/agent/litellm-models.json`. Configuration lives in
 * `~/.pi/agent/litellm.json`:
 *
 *   {
 *     "baseUrl": "http://localhost:4000",
 *     "apiKeyEnv": "LITELLM_API_KEY",
 *     "provider": "litellm",
 *     "modelsFile": "litellm-models.json"
 *   }
 *
 * `LITELLM_BASE_URL`, `LITELLM_API_KEY_ENV`, and `LITELLM_MODELS_FILE` are used
 * when the matching config field is absent. The API key itself is never stored;
 * only the name of the environment variable that holds it.
 *
 * Configure or refresh from a session:
 *   /litellm setup <backend-url> [api-key-env-var]
 *   /litellm refresh
 *   /litellm status
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ProviderConfig } from "@earendil-works/pi-coding-agent";

import { getApiProvider, lazyStream } from "@earendil-works/pi-ai/compat";
import { createRouter } from "./lib/litellm-router.ts";

const PROVIDER_ID = "litellm";
const DEFAULT_API_KEY_ENV = "LITELLM_API_KEY";
const CONFIG_FILE = "litellm.json";
const DEFAULT_MODELS_FILE = "litellm-models.json";
const FETCH_TIMEOUT_MS = 30_000;

type LiteLlmConfig = {
  baseUrl: string;
  apiKeyEnv: string;
  provider: string;
  modelsFile: string;
  router?: unknown;
};

type ChatModel = {
  type?: "chat";
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};

type ModelSnapshot = {
  version: 1;
  provider: string;
  baseUrl: string;
  fetchedAt: string;
  models: ChatModel[];
};

type RawModel = Record<string, unknown>;

function agentFile(name: string): string {
  return isAbsolute(name) ? name : join(getAgentDir(), name);
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`Invalid LiteLLM backend URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("LiteLLM backend URL must use http or https");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path || "/v1";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function loadConfig(): LiteLlmConfig | undefined {
  const file = readJson<Partial<LiteLlmConfig>>(agentFile(CONFIG_FILE)) ?? {};
  const baseUrl = file.baseUrl ?? process.env.LITELLM_BASE_URL;
  if (!baseUrl) return undefined;
  return {
    baseUrl: normalizeBaseUrl(baseUrl),
    router: file.router,
    apiKeyEnv: file.apiKeyEnv ?? process.env.LITELLM_API_KEY_ENV ?? DEFAULT_API_KEY_ENV,
    provider: file.provider ?? PROVIDER_ID,
    modelsFile: file.modelsFile ?? process.env.LITELLM_MODELS_FILE ?? DEFAULT_MODELS_FILE,
  };
}

function saveConfig(config: LiteLlmConfig): void {
  writeJson(agentFile(CONFIG_FILE), {
    baseUrl: config.baseUrl,
    router: config.router,
    apiKeyEnv: config.apiKeyEnv,
    provider: config.provider,
    modelsFile: config.modelsFile,
  });
}

function snapshotPath(config: LiteLlmConfig): string {
  return agentFile(config.modelsFile);
}

function loadSnapshot(config: LiteLlmConfig): ModelSnapshot | undefined {
  const snapshot = readJson<ModelSnapshot>(snapshotPath(config));
  if (!snapshot || snapshot.baseUrl !== config.baseUrl || snapshot.provider !== config.provider || !Array.isArray(snapshot.models)) return undefined;
  return snapshot;
}

function modelsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/models`;
}

function numberFrom(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}

function booleanFrom(...values: unknown[]): boolean {
  return values.some((value) => value === true || value === "true");
}

function perMillion(value: unknown): number {
  const number = numberFrom(value);
  return number === undefined ? 0 : number * 1_000_000;
}

function normalizeModel(raw: RawModel): ChatModel | undefined {
  const info = (raw.model_info ?? raw.modelInfo ?? {}) as RawModel;
  const params = (raw.litellm_params ?? raw.litellmParams ?? {}) as RawModel;
  const id = String(raw.id ?? raw.model_name ?? raw.modelName ?? raw.model ?? "").trim();
  if (!id) return undefined;
  const name = String(raw.model_name ?? raw.modelName ?? info.display_name ?? info.displayName ?? id);
  const contextWindow = numberFrom(
    info.max_input_tokens,
    info.maxInputTokens,
    info.max_tokens,
    info.maxTokens,
    raw.max_input_tokens,
    params.max_input_tokens,
  ) ?? 128_000;
  const maxTokens = numberFrom(
    info.max_output_tokens,
    info.maxOutputTokens,
    info.max_tokens,
    info.maxTokens,
    raw.max_output_tokens,
    params.max_output_tokens,
  ) ?? 8_192;
  const multimodal = booleanFrom(
    info.supports_vision,
    info.supportsVision,
    info.supports_image_input,
    raw.supports_vision,
  );
  return {
    type: "chat",
    id,
    name,
    reasoning: booleanFrom(info.supports_reasoning, info.supportsReasoning, raw.supports_reasoning),
    input: multimodal ? ["text", "image"] : ["text"],
    cost: {
      input: perMillion(info.input_cost_per_token ?? info.inputCostPerToken),
      output: perMillion(info.output_cost_per_token ?? info.outputCostPerToken),
      cacheRead: perMillion(info.cache_read_input_token_cost ?? info.cacheReadInputTokenCost),
      cacheWrite: perMillion(info.cache_creation_input_token_cost ?? info.cacheCreationInputTokenCost),
    },
    contextWindow: Math.max(1, Math.floor(contextWindow)),
    maxTokens: Math.max(1, Math.floor(maxTokens)),
  };
}

async function fetchModels(config: LiteLlmConfig, signal?: AbortSignal): Promise<ChatModel[]> {
  const key = process.env[config.apiKeyEnv];
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(modelsUrl(config.baseUrl), {
    headers: key ? { Authorization: `Bearer ${key}`, Accept: "application/json" } : { Accept: "application/json" },
    signal: combined,
  });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 300).replace(/\s+/g, " ");
    throw new Error(`LiteLLM ${response.status} ${response.statusText}${body ? `: ${body}` : ""}`);
  }
  const payload = (await response.json()) as Record<string, unknown> | RawModel[];
  const rawModels = Array.isArray(payload)
    ? payload
    : Array.isArray(payload.data)
      ? (payload.data as RawModel[])
      : Array.isArray(payload.models)
        ? (payload.models as RawModel[])
        : [];
  const seen = new Set<string>();
  const models: ChatModel[] = [];
  for (const raw of rawModels) {
    if (!raw || typeof raw !== "object") continue;
    const model = normalizeModel(raw as RawModel);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

function saveSnapshot(config: LiteLlmConfig, models: ChatModel[]): void {
  const snapshot: ModelSnapshot = {
    version: 1,
    provider: config.provider,
    baseUrl: config.baseUrl,
    fetchedAt: new Date().toISOString(),
    models,
  };
  writeJson(snapshotPath(config), snapshot);
}

function providerConfig(config: LiteLlmConfig, models: ChatModel[], refresh: (signal?: AbortSignal) => Promise<ChatModel[]>, report: (id: string, reason: string) => void): ProviderConfig {
  const router = createRouter(config.router, config.baseUrl);
  const routeApi = `litellm-router:${config.provider}`;
  let catalog = models;
  function modelList(): NonNullable<ProviderConfig["models"]> {
    if (!router) return catalog;
    const concrete = catalog.map(m => ({ ...m, api: "openai-completions" as const }));
    const candidates = catalog.filter(m => router.ids.has(m.id));
    if (!candidates.length || catalog.some(m => m.id === "auto")) return concrete;
    return [...concrete, {
      id: "auto", name: "Auto (LiteLLM router)", api: routeApi,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: candidates.every(m => m.reasoning),
      input: candidates.some(m => m.input.includes("image")) ? ["text", "image"] : ["text"],
      contextWindow: Math.min(...candidates.map(m => m.contextWindow)),
      maxTokens: Math.min(...candidates.map(m => m.maxTokens)),
    }];
  }
  return {
    name: "LiteLLM",
    baseUrl: config.baseUrl,
    apiKey: `$${config.apiKeyEnv}`,
    api: router ? routeApi : "openai-completions",
    models: modelList(),
    ...(router && { streamSimple: (model, context, options) => lazyStream(model, async () => {
      const available = catalog;
      const picked = await router.pick(available, context.messages, options?.sessionId,
        options?.apiKey ?? process.env[config.apiKeyEnv], options?.signal);
      const target = available.find(m => m.id === picked.id)!;
      const api = getApiProvider("openai-completions");
      if (!api) throw new Error("OpenAI completions adapter is unavailable.");
      report(target.id, picked.reason);
      return api.streamSimple({ ...model, ...target, api: "openai-completions" }, context, options);
    }, undefined, options?.signal) }),
    refreshModels: async (context) => {
      if (context.allowNetwork && !context.signal.aborted) {
        try {
          catalog = await refresh(context.signal);
        } catch {
          return modelList(); // Preserve the cached catalog on a network failure.
        }
      }
      return modelList();
    },
  };
}

export default function (pi: ExtensionAPI) {
  let config = loadConfig();
  let snapshot = config ? loadSnapshot(config) : undefined;
  let models = snapshot?.models ?? [];
  let lastRoute: string | undefined;
  let activeProvider = config?.provider ?? PROVIDER_ID;

  // Bound to the current UI selection, not the last model used in this session.
  let showRoute: ((id: string, reason: string) => void) | undefined;
  function showSelection(ctx: ExtensionContext, model = ctx.model) {
    showRoute = undefined;
    if (!ctx.hasUI) return;
    const status = (text: string) => ctx.ui.setStatus("litellm-router", `LiteLLM: ${text}`);
    if (!config || model?.provider !== activeProvider) return status("inactive");
    if (model.api !== `litellm-router:${activeProvider}`) return status(model.id);
    status("auto");
    showRoute = (id, reason) => status(`auto → ${id}${reason === "fallback" ? " (fallback)" : ""}`);
  }

  const refresh = async (signal?: AbortSignal): Promise<ChatModel[]> => {
    if (!config) throw new Error("LiteLLM is not configured. Run /litellm setup <url> [api-key-env-var].");
    const fetched = await fetchModels(config, signal);
    saveSnapshot(config, fetched);
    models = fetched;
    snapshot = loadSnapshot(config);
    return fetched;
  };

  const register = () => {
    if (!config) return;
    activeProvider = config.provider;
    pi.registerProvider(activeProvider, providerConfig(config, models, refresh, (id, reason) => {
      lastRoute = `${activeProvider}/${id} (${reason})`;
      showRoute?.(id, reason);
    }));
  };

  // Cached models are available immediately, including to `pi --list-models`.
  register();

  // If this is a fresh configuration, fetch once in the background. Existing
  // snapshots stay cheap; /litellm refresh updates them explicitly.
  pi.on("session_start", (_event, ctx) => {
    showSelection(ctx);
    if (!config || models.length > 0) return;
    void refresh()
      .then(() => register())
      .catch(() => {});
  });

  pi.on("model_select", (event, ctx) => showSelection(ctx, event.model));
  pi.on("before_agent_start", (_event, ctx) => showSelection(ctx));
  pi.on("session_shutdown", () => { showRoute = undefined; });

  pi.registerCommand("litellm", {
    description: "Configure or refresh the LiteLLM provider",
    getArgumentCompletions: (prefix) => {
      const matches = ["setup", "refresh", "status"].filter((value) => value.startsWith(prefix));
      return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const action = parts[0]?.toLowerCase() ?? "status";

      if (action === "setup") {
        const baseUrl = parts[1];
        if (!baseUrl) {
          ctx.ui.notify("Usage: /litellm setup <backend-url> [api-key-env-var]", "warning");
          return;
        }
        const apiKeyEnv = parts[2] ?? DEFAULT_API_KEY_ENV;
        try {
          config = {
            baseUrl: normalizeBaseUrl(baseUrl),
            apiKeyEnv,
            provider: config?.provider ?? PROVIDER_ID,
            modelsFile: config?.modelsFile ?? DEFAULT_MODELS_FILE,
            router: config?.baseUrl === normalizeBaseUrl(baseUrl) ? config.router : undefined,
          };
          models = [];
          snapshot = undefined;
          saveConfig(config);
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          return;
        }
        try {
          const fetched = await refresh();
          register();
          ctx.ui.notify(
            `LiteLLM configured: ${fetched.length} model(s) from ${config.baseUrl}. Saved to ${snapshotPath(config)}.`,
            "info",
          );
        } catch (error) {
          register();
          ctx.ui.notify(
            `LiteLLM config saved, but fetching models failed: ${error instanceof Error ? error.message : String(error)}`,
            "warning",
          );
        }
        return;
      }

      if (action === "refresh") {
        if (!config) {
          ctx.ui.notify("LiteLLM is not configured. Run /litellm setup <backend-url> [api-key-env-var].", "warning");
          return;
        }
        try {
          const fetched = await refresh();
          register();
          ctx.ui.notify(
            `LiteLLM refreshed: ${fetched.length} model(s). Saved to ${snapshotPath(config)}.`,
            "info",
          );
        } catch (error) {
          ctx.ui.notify(`LiteLLM refresh failed: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }

      if (action !== "status") {
        ctx.ui.notify(`Unknown /litellm action "${action}". Use setup, refresh, or status.`, "warning");
        return;
      }

      if (!config) {
        ctx.ui.notify(
          "LiteLLM is not configured. Set LITELLM_BASE_URL or run /litellm setup <backend-url> [api-key-env-var].",
          "info",
        );
        return;
      }
      const keyPresent = process.env[config.apiKeyEnv] ? "set" : "not set";
      const fetchedAt = snapshot?.fetchedAt ? `, fetched ${snapshot.fetchedAt}` : ", never fetched";
      ctx.ui.notify(
        `LiteLLM provider "${activeProvider}" → ${config.baseUrl}; ${models.length} model(s)${fetchedAt}; ` +
          `${config.apiKeyEnv} is ${keyPresent}; models file ${snapshotPath(config)}.` +
          (lastRoute ? ` Last auto route: ${lastRoute}.` : ""),
        "info",
      );
    },
  });
}
