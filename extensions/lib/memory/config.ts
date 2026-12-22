import { join } from "node:path";
import { mutateSettings, readSettingsWithWarnings } from "../settings.ts";

export const MAX_RECALL_ITEMS = 25;
export const MEMORY_DEFAULTS = {
  semanticRecall: false,
  recentCount: 10,
  confirmOverwrite: true,
  maxRecallTokens: 1_200,
  maxRecallItems: 8,
  maxSemanticRecallItems: 2,
  maxMemoriesPerProject: 1_000 as number | null,
  learner: { model: null as string | null, thinking: "low" as "off" | "minimal" | "low" | "medium" | "high" | "xhigh", maxFactsPerRun: 10, timeoutMs: 30_000 },
};

export type MemoryConfig = typeof MEMORY_DEFAULTS;
function object(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function checkKeys(value: Record<string, unknown>, defaults: object, label: string) {
  if (Object.keys(value).some(key => !Object.hasOwn(defaults, key))) throw new Error(`Unknown ${label} setting.`);
}

function boolean(value: unknown, fallback: boolean, key: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`memory.${key} must be boolean.`);
  return value;
}

function integer(value: unknown, fallback: number, min: number, max: number, key: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`memory.${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

export function parseMemorySettings(rawGlobal?: unknown): MemoryConfig {
  const g = object(rawGlobal, "Global memory settings");
  const l = object(g.learner, "Memory learner settings");
  const d = MEMORY_DEFAULTS;
  checkKeys(l, d.learner, "memory learner");
  const model = l.model === undefined ? d.learner.model : l.model;
  if (model !== null && (typeof model !== "string" || !model.trim() || model.length > 200 || /[\p{Cc}\p{Cf}]/u.test(model))) {
    throw new Error("memory.learner.model must be a model name or null.");
  }
  const thinking = l.thinking === undefined ? d.learner.thinking : l.thinking;
  if (thinking !== "off" && thinking !== "minimal" && thinking !== "low" && thinking !== "medium" && thinking !== "high" && thinking !== "xhigh") {
    throw new Error("memory.learner.thinking is invalid.");
  }
  return {
    semanticRecall: boolean(g.semanticRecall, d.semanticRecall, "semanticRecall"),
    recentCount: integer(g.recentCount, d.recentCount, 1, 25, "recentCount"),
    confirmOverwrite: boolean(g.confirmOverwrite, d.confirmOverwrite, "confirmOverwrite"),
    maxRecallTokens: integer(g.maxRecallTokens, d.maxRecallTokens, 256, 8_192, "maxRecallTokens"),
    maxRecallItems: integer(g.maxRecallItems, d.maxRecallItems, 1, MAX_RECALL_ITEMS, "maxRecallItems"),
    maxSemanticRecallItems: integer(g.maxSemanticRecallItems, d.maxSemanticRecallItems, 1, MAX_RECALL_ITEMS, "maxSemanticRecallItems"),
    maxMemoriesPerProject: g.maxMemoriesPerProject === null ? null :
      integer(g.maxMemoriesPerProject, d.maxMemoriesPerProject!, 1, Number.MAX_SAFE_INTEGER, "maxMemoriesPerProject"),
    learner: {
      model: model?.trim() ?? null, thinking,
      maxFactsPerRun: integer(l.maxFactsPerRun, d.learner.maxFactsPerRun, 1, 20, "learner.maxFactsPerRun"),
      timeoutMs: integer(l.timeoutMs, d.learner.timeoutMs, 1_000, 120_000, "learner.timeoutMs"),
    },
  };
}

export const memorySettingsPath = (agentDir: string) => join(agentDir, "settings.json");

export function readMemorySettings(path: string): MemoryConfig {
  const { settings, malformed } = readSettingsWithWarnings(path);
  if (malformed) throw new Error("Memory is unavailable: Pi settings are unreadable or malformed.");
  return parseMemorySettings(settings.memory);
}

export function setMemoryLearnerModel(path: string, model: string | undefined) {
  const result = mutateSettings((settings) => {
    const memory = { ...object(settings.memory, "Memory settings") };
    const learner = { ...object(memory.learner, "Memory learner settings") };
    if (model === undefined) delete learner.model;
    else learner.model = model;
    if (Object.keys(learner).length) memory.learner = learner;
    else delete memory.learner;
    parseMemorySettings(memory);
    return { memory: Object.keys(memory).length ? memory : undefined };
  }, { path });
  if (!result.ok) throw new Error(result.error);
}
