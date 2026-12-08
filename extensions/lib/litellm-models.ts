export type ChatModel = {
  type?: "chat";
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};

import { fetchWithRetry, retryDelaysFromPolicy, DEFAULT_LITELLM_RETRY_POLICY } from "./litellm-retry.ts";

export type RawModel = Record<string, unknown>;

const FETCH_TIMEOUT_MS = 30_000;
const CAPABILITY_KEYS = new Set([
  "supports_vision",
  "supportsVision",
  "supports_image_input",
  "supports_reasoning",
  "supportsReasoning",
]);

function asRecord(value: unknown): RawModel | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RawModel) : undefined;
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

function mergeDefined(target: RawModel, source: RawModel | undefined, { orCapabilities = false } = {}): RawModel {
  if (!source) return target;
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value === null) continue;
    if (orCapabilities && CAPABILITY_KEYS.has(key)) {
      if (value === true || value === "true") {
        target[key] = true;
      } else if (target[key] === undefined || target[key] === null) {
        target[key] = value;
      }
      continue;
    }
    if (target[key] === undefined || target[key] === null) {
      target[key] = value;
    }
  }
  return target;
}

export function extractRawModels(payload: unknown): RawModel[] {
  if (Array.isArray(payload)) {
    return payload.filter((item): item is RawModel => Boolean(asRecord(item)));
  }
  const obj = asRecord(payload);
  if (!obj) return [];
  const list = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  return list.filter((item): item is RawModel => Boolean(asRecord(item)));
}

function indexModelInfo(entries: RawModel[]): Map<string, { modelName?: string; info: RawModel; params: RawModel }> {
  const byId = new Map<string, { modelName?: string; info: RawModel; params: RawModel }>();
  for (const entry of entries) {
    const id = String(entry.model_name ?? entry.modelName ?? entry.id ?? "").trim();
    if (!id) continue;
    let bucket = byId.get(id);
    if (!bucket) {
      bucket = { info: {}, params: {} };
      byId.set(id, bucket);
    }
    if (!bucket.modelName && typeof entry.model_name === "string" && entry.model_name.trim()) {
      bucket.modelName = entry.model_name.trim();
    }
    mergeDefined(bucket.info, asRecord(entry.model_info ?? entry.modelInfo), { orCapabilities: true });
    mergeDefined(bucket.params, asRecord(entry.litellm_params ?? entry.litellmParams));
  }
  return byId;
}

function indexModelGroups(entries: RawModel[]): Map<string, RawModel> {
  const byId = new Map<string, RawModel>();
  for (const entry of entries) {
    const id = String(entry.model_group ?? entry.modelGroup ?? entry.model_name ?? entry.id ?? "").trim();
    if (!id) continue;
    const existing = byId.get(id);
    if (existing) {
      mergeDefined(existing, entry, { orCapabilities: true });
    } else {
      byId.set(id, { ...entry });
    }
  }
  return byId;
}

export function mergeModelMetadata(
  rawModels: RawModel[],
  modelInfoEntries: RawModel[] = [],
  modelGroupEntries: RawModel[] = [],
): RawModel[] {
  const infoById = indexModelInfo(modelInfoEntries);
  const groupById = indexModelGroups(modelGroupEntries);

  return rawModels.map((raw) => {
    const id = String(raw.id ?? raw.model_name ?? raw.modelName ?? raw.model ?? "").trim();
    if (!id) return raw;
    const infoBucket = infoById.get(id);
    const groupEntry = groupById.get(id);
    if (!infoBucket && !groupEntry) return raw;

    const merged: RawModel = { ...raw };
    if (groupEntry) {
      const { model_group: _mg, modelGroup: _mg2, ...groupFields } = groupEntry;
      mergeDefined(merged, groupFields, { orCapabilities: true });
    }
    if (infoBucket?.modelName && merged.model_name === undefined) {
      merged.model_name = infoBucket.modelName;
    }

    const baseInfo = asRecord(raw.model_info ?? raw.modelInfo);
    const mergedInfo: RawModel = {};
    if (baseInfo) mergeDefined(mergedInfo, baseInfo, { orCapabilities: true });
    if (infoBucket) mergeDefined(mergedInfo, infoBucket.info, { orCapabilities: true });
    if (Object.keys(mergedInfo).length > 0) {
      merged.model_info = mergedInfo;
    }

    const baseParams = asRecord(raw.litellm_params ?? raw.litellmParams);
    const mergedParams: RawModel = {};
    if (baseParams) mergeDefined(mergedParams, baseParams);
    if (infoBucket) mergeDefined(mergedParams, infoBucket.params);
    if (Object.keys(mergedParams).length > 0) {
      merged.litellm_params = mergedParams;
    }

    return merged;
  });
}

export function normalizeModel(raw: RawModel): ChatModel | undefined {
  const info = asRecord(raw.model_info ?? raw.modelInfo) ?? {};
  const params = asRecord(raw.litellm_params ?? raw.litellmParams) ?? {};
  const id = String(raw.id ?? raw.model_name ?? raw.modelName ?? raw.model ?? "").trim();
  if (!id) return undefined;
  const name = String(raw.model_name ?? raw.modelName ?? info.display_name ?? info.displayName ?? id);
  const contextWindow = numberFrom(
    info.max_input_tokens,
    info.maxInputTokens,
    info.max_tokens,
    info.maxTokens,
    raw.max_input_tokens,
    raw.maxInputTokens,
    params.max_input_tokens,
    raw.max_tokens,
  ) ?? 128_000;
  const maxTokens = numberFrom(
    info.max_output_tokens,
    info.maxOutputTokens,
    info.max_tokens,
    info.maxTokens,
    raw.max_output_tokens,
    raw.maxOutputTokens,
    params.max_output_tokens,
    raw.max_tokens,
  ) ?? 8_192;
  const multimodal = booleanFrom(
    info.supports_vision,
    info.supportsVision,
    info.supports_image_input,
    raw.supports_vision,
    raw.supportsVision,
    raw.supports_image_input,
  );
  return {
    type: "chat",
    id,
    name,
    reasoning: booleanFrom(
      info.supports_reasoning,
      info.supportsReasoning,
      raw.supports_reasoning,
      raw.supportsReasoning,
    ),
    input: multimodal ? ["text", "image"] : ["text"],
    cost: {
      input: perMillion(info.input_cost_per_token ?? info.inputCostPerToken ?? raw.input_cost_per_token ?? raw.inputCostPerToken),
      output: perMillion(info.output_cost_per_token ?? info.outputCostPerToken ?? raw.output_cost_per_token ?? raw.outputCostPerToken),
      cacheRead: perMillion(
        info.cache_read_input_token_cost ?? info.cacheReadInputTokenCost ?? raw.cache_read_input_token_cost ?? raw.cacheReadInputTokenCost,
      ),
      cacheWrite: perMillion(
        info.cache_creation_input_token_cost ??
          info.cacheCreationInputTokenCost ??
          raw.cache_creation_input_token_cost ??
          raw.cacheCreationInputTokenCost,
      ),
    },
    contextWindow: Math.max(1, Math.floor(contextWindow)),
    maxTokens: Math.max(1, Math.floor(maxTokens)),
  };
}

async function fetchOptionalRawModels(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<{ status: number; entries: RawModel[] }> {
  try {
    const response = await request(url, { headers, signal });
    if (!response.ok) return { status: response.status, entries: [] };
    const payload = await response.json();
    return { status: response.status, entries: extractRawModels(payload) };
  } catch {
    return { status: 0, entries: [] };
  }
}

export async function fetchLiteLlmModels(
  baseUrl: string,
  apiKey?: string,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
  retryDelays: readonly number[] = retryDelaysFromPolicy(DEFAULT_LITELLM_RETRY_POLICY),
): Promise<ChatModel[]> {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const rootBase = cleanBase.replace(/\/v1$/, "");
  const headers: Record<string, string> = apiKey
    ? { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }
    : { Accept: "application/json" };

  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  const [response, initialInfoResult, groupResult] = await Promise.all([
    fetchWithRetry(request, `${cleanBase}/models`, { headers }, {
      signal,
      timeoutMs: FETCH_TIMEOUT_MS,
      delays: retryDelays,
    }),
    fetchOptionalRawModels(`${cleanBase}/model/info`, headers, combined, request),
    fetchOptionalRawModels(`${rootBase}/model_group/info`, headers, combined, request),
  ]);

  if (!response.ok) {
    const body = (await response.text()).slice(0, 300).replace(/\s+/g, " ");
    throw new Error(`LiteLLM ${response.status} ${response.statusText}${body ? `: ${body}` : ""}`);
  }
  const rawModels = extractRawModels(await response.json());

  let infoResult = initialInfoResult;
  if (infoResult.status === 404 && rootBase !== cleanBase && !combined.aborted) {
    infoResult = await fetchOptionalRawModels(`${rootBase}/model/info`, headers, combined, request);
  }

  const enriched = mergeModelMetadata(rawModels, infoResult.entries, groupResult.entries);
  const seen = new Set<string>();
  const models: ChatModel[] = [];
  for (const raw of enriched) {
    const model = normalizeModel(raw);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}
