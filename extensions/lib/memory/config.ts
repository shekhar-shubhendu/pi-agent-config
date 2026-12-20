import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { mutateSettings, readSettingsWithWarnings } from "../settings.ts";

export const MAX_RECALL_ITEMS = 25;
export const MEMORY_DEFAULTS = {
  enabled: false,
  masterEnabled: true,
  autoCapture: false,
  autoRecall: true,
  semanticRecall: false,
  autoRecent: false,
  recentCount: 10,
  confirmLearning: true,
  confirmOverwrite: true,
  maxRecallTokens: 1_200,
  maxRecallItems: 8,
  maxSemanticRecallItems: 2,
  maxMemoriesPerProject: 500,
  maxCheckpointsPerProject: 50,
  learner: { model: null as string | null, thinking: "low" as "off" | "minimal" | "low" | "medium" | "high" | "xhigh", maxFactsPerRun: 10, timeoutMs: 30_000 },
};

export type MemoryConfig = typeof MEMORY_DEFAULTS;
export interface MemorySettings {
  global: MemoryConfig;
  projectEnabled?: boolean;
  enabled: boolean;
}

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

export function parseMemorySettings(rawGlobal?: unknown, rawProject?: unknown): MemorySettings {
  const g = object(rawGlobal, "Global memory settings");
  const p = object(rawProject, "Project memory settings");
  const l = object(g.learner, "Memory learner settings");
  const d = MEMORY_DEFAULTS;
  checkKeys(g, d, "global memory");
  checkKeys(p, { enabled: true }, "project memory");
  checkKeys(l, d.learner, "memory learner");
  const model = l.model === undefined ? d.learner.model : l.model;
  if (model !== null && (typeof model !== "string" || !model.trim() || model.length > 200 || /[\p{Cc}\p{Cf}]/u.test(model))) {
    throw new Error("memory.learner.model must be a model name or null.");
  }
  const thinking = l.thinking === undefined ? d.learner.thinking : l.thinking;
  if (thinking !== "off" && thinking !== "minimal" && thinking !== "low" && thinking !== "medium" && thinking !== "high" && thinking !== "xhigh") {
    throw new Error("memory.learner.thinking is invalid.");
  }
  const global: MemoryConfig = {
    enabled: boolean(g.enabled, d.enabled, "enabled"),
    masterEnabled: boolean(g.masterEnabled, d.masterEnabled, "masterEnabled"),
    autoCapture: boolean(g.autoCapture, d.autoCapture, "autoCapture"),
    autoRecall: boolean(g.autoRecall, d.autoRecall, "autoRecall"),
    semanticRecall: boolean(g.semanticRecall, d.semanticRecall, "semanticRecall"),
    autoRecent: boolean(g.autoRecent, d.autoRecent, "autoRecent"),
    recentCount: integer(g.recentCount, d.recentCount, 1, 25, "recentCount"),
    confirmLearning: boolean(g.confirmLearning, d.confirmLearning, "confirmLearning"),
    confirmOverwrite: boolean(g.confirmOverwrite, d.confirmOverwrite, "confirmOverwrite"),
    maxRecallTokens: integer(g.maxRecallTokens, d.maxRecallTokens, 256, 8_192, "maxRecallTokens"),
    maxRecallItems: integer(g.maxRecallItems, d.maxRecallItems, 1, MAX_RECALL_ITEMS, "maxRecallItems"),
    maxSemanticRecallItems: integer(g.maxSemanticRecallItems, d.maxSemanticRecallItems, 1, MAX_RECALL_ITEMS, "maxSemanticRecallItems"),
    maxMemoriesPerProject: integer(g.maxMemoriesPerProject, d.maxMemoriesPerProject, 1, 5_000, "maxMemoriesPerProject"),
    maxCheckpointsPerProject: integer(g.maxCheckpointsPerProject, d.maxCheckpointsPerProject, 1, 500, "maxCheckpointsPerProject"),
    learner: {
      model: model?.trim() ?? null, thinking,
      maxFactsPerRun: integer(l.maxFactsPerRun, d.learner.maxFactsPerRun, 1, 20, "learner.maxFactsPerRun"),
      timeoutMs: integer(l.timeoutMs, d.learner.timeoutMs, 1_000, 120_000, "learner.timeoutMs"),
    },
  };
  const projectEnabled = p.enabled === undefined ? undefined : boolean(p.enabled, false, "enabled");
  return { global, projectEnabled, enabled: global.masterEnabled && (projectEnabled ?? global.enabled) };
}

function checkLocalPath(path: string) {
  for (const part of [dirname(path), path]) {
    if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Project memory settings cannot use a symlinked .pi directory or settings file.");
    }
  }
}

export function memorySettingsPaths(agentDir: string, root: string) {
  return { global: join(agentDir, "settings.json"), project: join(root, ".pi", "settings.json") };
}

type SettingsPaths = ReturnType<typeof memorySettingsPaths>;

export function readMemorySettings(paths: SettingsPaths): MemorySettings {
  checkLocalPath(paths.project);
  const global = readSettingsWithWarnings(paths.global);
  const project = readSettingsWithWarnings(paths.project);
  if (global.malformed || project.malformed) throw new Error("Memory is unavailable: a Pi settings file is unreadable or malformed.");
  return parseMemorySettings(global.settings.memory, project.settings.memory);
}

export function setMemorySetting<K extends "enabled" | "autoCapture" | "masterEnabled" | "autoRecall" | "autoRecent" | "recentCount">(
  paths: SettingsPaths, scope: "global" | "project", key: K, value: (typeof MEMORY_DEFAULTS)[K] | undefined,
) {
  if (scope === "project") checkLocalPath(paths.project);
  const result = mutateSettings((settings) => {
    const memory = { ...object(settings.memory, "Memory settings") };
    if (value === undefined) delete memory[key];
    else memory[key] = value;
    if (scope === "global") parseMemorySettings(memory, undefined);
    else parseMemorySettings(undefined, memory);
    return { memory: Object.keys(memory).length ? memory : undefined };
  }, { path: paths[scope] });
  if (!result.ok) throw new Error(result.error);
}

export function setMemoryLearnerModel(paths: SettingsPaths, model: string | undefined) {
  const result = mutateSettings((settings) => {
    const memory = { ...object(settings.memory, "Memory settings") };
    const learner = { ...object(memory.learner, "Memory learner settings") };
    if (model === undefined) delete learner.model;
    else learner.model = model;
    if (Object.keys(learner).length) memory.learner = learner;
    else delete memory.learner;
    parseMemorySettings(memory, undefined);
    return { memory: Object.keys(memory).length ? memory : undefined };
  }, { path: paths.global });
  if (!result.ok) throw new Error(result.error);
}
