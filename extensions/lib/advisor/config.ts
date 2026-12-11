/**
 * advisor/config — configuration types, parsing, validation, persistence,
 * usage records, and `/advisor` tab completions.
 */

import { readSettings, registerSettingValidator, updateSetting } from "../settings.ts";

export type AdvisorSeverity = "nit" | "concern" | "blocker";
export type AdvisorReviewMode = "turn" | "agent-end";
export type AdvisorSyncBacklog = "off" | 1 | 3 | 5 | "strict";

export interface AdvisorConfig {
  /** Off by default: every reviewed update costs advisor model calls. */
  enabled: boolean;
  /** `provider/model` spec. Unset means "use the session model". */
  model?: string;
  /** Notes below this severity are dropped. */
  minSeverity: AdvisorSeverity;
  /** When to enqueue advisor reviews: after every eligible turn or at agent-end. */
  reviewMode: AdvisorReviewMode;
  /** Review every N-th eligible update (default 1). */
  reviewInterval: number;
  /** Lowest severity that wakes an idle/finished primary agent. */
  continueSeverity: AdvisorSeverity;
  /** Turns after an interrupting steer where concerns downgrade to quiet asides. */
  immuneTurns: number;
  /** Catch-up gating policy before primary continues. */
  syncBacklog: AdvisorSyncBacklog;
  /** Per-review cap on non-blocker notes (`blocker` exempt). */
  maxNotesPerUpdate: number;
  /** Whether to include primary assistant thinking blocks in deltas. */
  includeReasoning: boolean;
  /** Per-review timeout in ms. */
  timeoutMs: number;
  /** Max LLM turns per advisor review cycle. */
  maxStepsPerReview: number;
}

export const DEFAULT_ADVISOR_CONFIG: AdvisorConfig = {
  enabled: false,
  minSeverity: "nit",
  reviewMode: "turn",
  reviewInterval: 1,
  continueSeverity: "concern",
  immuneTurns: 3,
  syncBacklog: "off",
  maxNotesPerUpdate: 4,
  includeReasoning: true,
  timeoutMs: 30_000,
  maxStepsPerReview: 8,
};

const SEVERITY_RANK: Record<AdvisorSeverity, number> = {
  nit: 1,
  concern: 2,
  blocker: 3,
};

const SEVERITIES: readonly AdvisorSeverity[] = ["nit", "concern", "blocker"];
const REVIEW_MODES: readonly AdvisorReviewMode[] = ["turn", "agent-end"];
const SYNC_BACKLOG_VALUES: readonly AdvisorSyncBacklog[] = ["off", 1, 3, 5, "strict"];

export function isAdvisorSeverity(value: unknown): value is AdvisorSeverity {
  return typeof value === "string" && SEVERITIES.includes(value as AdvisorSeverity);
}

export function isAdvisorReviewMode(value: unknown): value is AdvisorReviewMode {
  return typeof value === "string" && REVIEW_MODES.includes(value as AdvisorReviewMode);
}

export function parseSyncBacklog(value: unknown): AdvisorSyncBacklog | undefined {
  if (value === "off" || value === "strict") return value;
  if (value === 1 || value === 3 || value === 5) return value;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "off" || trimmed === "strict") return trimmed;
    if (trimmed === "1") return 1;
    if (trimmed === "3") return 3;
    if (trimmed === "5") return 5;
  }
  return undefined;
}

export function isAdvisorSyncBacklog(value: unknown): value is AdvisorSyncBacklog {
  return SYNC_BACKLOG_VALUES.includes(value as AdvisorSyncBacklog);
}

export function severityRank(severity: AdvisorSeverity): number {
  return SEVERITY_RANK[severity];
}

export function meetsMinSeverity(severity: AdvisorSeverity, minSeverity: AdvisorSeverity): boolean {
  return severityRank(severity) >= severityRank(minSeverity);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Tolerant settings parser. Accepts `"advisor": true` as shorthand for
 * `{ enabled: true }` and ignores unknown or invalid fields instead of
 * throwing, so a hand-edited settings.json cannot disable the extension.
 */
export function parseAdvisorConfig(raw: unknown): AdvisorConfig {
  if (typeof raw === "boolean") {
    return { ...DEFAULT_ADVISOR_CONFIG, enabled: raw };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_ADVISOR_CONFIG };
  }
  const data = raw as Record<string, unknown>;
  const model = typeof data.model === "string" && data.model.trim() ? data.model.trim() : undefined;
  const syncBacklog = parseSyncBacklog(data.syncBacklog);

  return {
    enabled: typeof data.enabled === "boolean" ? data.enabled : DEFAULT_ADVISOR_CONFIG.enabled,
    ...(model ? { model } : {}),
    minSeverity: isAdvisorSeverity(data.minSeverity)
      ? data.minSeverity
      : DEFAULT_ADVISOR_CONFIG.minSeverity,
    reviewMode: isAdvisorReviewMode(data.reviewMode)
      ? data.reviewMode
      : DEFAULT_ADVISOR_CONFIG.reviewMode,
    reviewInterval: clampInt(data.reviewInterval, DEFAULT_ADVISOR_CONFIG.reviewInterval, 1, 20),
    continueSeverity: isAdvisorSeverity(data.continueSeverity)
      ? data.continueSeverity
      : DEFAULT_ADVISOR_CONFIG.continueSeverity,
    immuneTurns: clampInt(data.immuneTurns, DEFAULT_ADVISOR_CONFIG.immuneTurns, 0, 20),
    syncBacklog: syncBacklog ?? DEFAULT_ADVISOR_CONFIG.syncBacklog,
    maxNotesPerUpdate: clampInt(data.maxNotesPerUpdate, DEFAULT_ADVISOR_CONFIG.maxNotesPerUpdate, 1, 32),
    includeReasoning:
      typeof data.includeReasoning === "boolean"
        ? data.includeReasoning
        : DEFAULT_ADVISOR_CONFIG.includeReasoning,
    timeoutMs: clampInt(data.timeoutMs, DEFAULT_ADVISOR_CONFIG.timeoutMs, 2_000, 300_000),
    maxStepsPerReview: clampInt(data.maxStepsPerReview, DEFAULT_ADVISOR_CONFIG.maxStepsPerReview, 1, 24),
  };
}

export interface AdvisorUsageRecord {
  kind: "advisor";
  provider: string;
  model: string;
  usage: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: { total?: number };
  };
  note?: string;
}

/**
 * Build the `pi.appendUsage` record for one advisor call.
 */
export function buildAdvisorUsageRecord(
  response: { provider?: string; model?: string; usage?: AdvisorUsageRecord["usage"] },
  fallback: { provider: string; id: string },
  note?: string,
): AdvisorUsageRecord | undefined {
  if (!response.usage) return undefined;
  return {
    kind: "advisor",
    provider: response.provider || fallback.provider,
    model: response.model || fallback.id,
    usage: response.usage,
    ...(note ? { note } : {}),
  };
}

export type AdvisorSaveResult = { ok: true } | { ok: false; error: string };

export function loadAdvisorConfigFromFile(path: string): AdvisorConfig {
  return parseAdvisorConfig(readSettings(path).advisor);
}

registerSettingValidator("advisor", (value) => {
  if (typeof value === "boolean") return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return 'must be true/false or an object such as { "enabled": true, "minSeverity": "concern" }';
  }
  const data = value as Record<string, unknown>;
  if (data.enabled !== undefined && typeof data.enabled !== "boolean") {
    return '"enabled" must be true or false';
  }
  if (data.model !== undefined && (typeof data.model !== "string" || !data.model.trim())) {
    return '"model" must be a "provider/model" string';
  }
  if (data.minSeverity !== undefined && !isAdvisorSeverity(data.minSeverity)) {
    return '"minSeverity" must be one of nit, concern, blocker';
  }
  if (data.reviewMode !== undefined && !isAdvisorReviewMode(data.reviewMode)) {
    return '"reviewMode" must be "turn" or "agent-end"';
  }
  if (data.continueSeverity !== undefined && !isAdvisorSeverity(data.continueSeverity)) {
    return '"continueSeverity" must be one of nit, concern, blocker';
  }
  if (data.syncBacklog !== undefined && parseSyncBacklog(data.syncBacklog) === undefined) {
    return '"syncBacklog" must be one of "off", 1, 3, 5, or "strict"';
  }
  if (data.includeReasoning !== undefined && typeof data.includeReasoning !== "boolean") {
    return '"includeReasoning" must be true or false';
  }
  for (const key of [
    "reviewInterval",
    "immuneTurns",
    "maxNotesPerUpdate",
    "timeoutMs",
    "maxStepsPerReview",
  ] as const) {
    if (data[key] !== undefined && typeof data[key] !== "number") {
      return `"${key}" must be a number`;
    }
  }
  return undefined;
});

export function saveAdvisorConfigToFile(path: string, config: AdvisorConfig): AdvisorSaveResult {
  const value: Record<string, unknown> = {
    enabled: config.enabled,
    minSeverity: config.minSeverity,
    reviewMode: config.reviewMode,
    reviewInterval: config.reviewInterval,
    continueSeverity: config.continueSeverity,
    immuneTurns: config.immuneTurns,
    syncBacklog: config.syncBacklog,
    maxNotesPerUpdate: config.maxNotesPerUpdate,
    includeReasoning: config.includeReasoning,
    timeoutMs: config.timeoutMs,
    maxStepsPerReview: config.maxStepsPerReview,
  };
  if (config.model) value.model = config.model;
  const result = updateSetting("advisor", value, { path });
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

export interface AdvisorCompletion {
  value: string;
  label: string;
  description?: string;
}

export interface ModelCandidateLike {
  provider: string;
  id: string;
}

const ADVISOR_SUBCOMMANDS: readonly AdvisorCompletion[] = [
  { value: "on", label: "on", description: "Enable the advisor (persisted)" },
  { value: "off", label: "off", description: "Disable the advisor" },
  { value: "model ", label: "model", description: "Pick or set the advisor model" },
  { value: "min ", label: "min", description: "Drop notes below a severity" },
  { value: "mode ", label: "mode", description: "Review cadence: turn | agent-end" },
  { value: "sync ", label: "sync", description: "Catch-up gating: off | 1 | 3 | 5 | strict" },
  { value: "status", label: "status", description: "Show advisor status" },
  { value: "help", label: "help", description: "Show /advisor usage" },
];

const SEVERITY_COMPLETIONS: readonly AdvisorCompletion[] = [
  { value: "min nit", label: "nit", description: "Show every note" },
  { value: "min concern", label: "concern", description: "Only risks and blockers" },
  { value: "min blocker", label: "blocker", description: "Only hard blockers" },
];

const MODE_COMPLETIONS: readonly AdvisorCompletion[] = [
  { value: "mode turn", label: "turn", description: "Review after every eligible turn" },
  { value: "mode agent-end", label: "agent-end", description: "Review only before the agent settles" },
];

const SYNC_COMPLETIONS: readonly AdvisorCompletion[] = [
  { value: "sync off", label: "off", description: "Asynchronous (never block primary)" },
  { value: "sync 1", label: "1", description: "Wait if backlog > 1 (up to 30s)" },
  { value: "sync 3", label: "3", description: "Wait if backlog > 3 (up to 30s)" },
  { value: "sync 5", label: "5", description: "Wait if backlog > 5 (up to 30s)" },
  { value: "sync strict", label: "strict", description: "Wait until all reviews complete" },
];

export function buildAdvisorCompletions(
  prefix: string,
  models: readonly ModelCandidateLike[] = [],
): AdvisorCompletion[] | null {
  const trimmed = prefix.trimStart();
  const firstSpace = trimmed.search(/\s/);
  if (firstSpace === -1) {
    const lower = trimmed.toLowerCase();
    if (lower === "min" || lower === "model" || lower === "mode" || lower === "sync") {
      return buildAdvisorCompletions(`${lower} `, models);
    }
    const matches = ADVISOR_SUBCOMMANDS.filter((item) => item.value.startsWith(lower));
    return matches.length > 0 ? matches.map((item) => ({ ...item })) : null;
  }

  const command = trimmed.slice(0, firstSpace).toLowerCase();
  const rest = trimmed.slice(firstSpace).trimStart();
  const lowerRest = rest.toLowerCase();

  if (command === "min") {
    const items = SEVERITY_COMPLETIONS.filter((item) => item.label.startsWith(lowerRest));
    return items.length > 0 ? items.map((item) => ({ ...item })) : null;
  }

  if (command === "mode") {
    const items = MODE_COMPLETIONS.filter((item) => item.label.startsWith(lowerRest));
    return items.length > 0 ? items.map((item) => ({ ...item })) : null;
  }

  if (command === "sync") {
    const items = SYNC_COMPLETIONS.filter((item) => item.label.startsWith(lowerRest));
    return items.length > 0 ? items.map((item) => ({ ...item })) : null;
  }

  if (command === "model") {
    const items: AdvisorCompletion[] = [];
    if ("clear".startsWith(lowerRest)) {
      items.push({ value: "model clear", label: "clear", description: "Use the active session model" });
    }
    for (const model of models) {
      const full = `${model.provider}/${model.id}`;
      if (full.toLowerCase().startsWith(lowerRest) || model.id.toLowerCase().startsWith(lowerRest)) {
        items.push({ value: `model ${full}`, label: full });
      }
    }
    return items.length > 0 ? items.slice(0, 30) : null;
  }

  return null;
}
