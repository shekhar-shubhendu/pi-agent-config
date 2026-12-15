/**
 * advisor — pure logic for the advisor extension.
 *
 * The advisor is a second model that reads a compact digest of every turn the
 * main agent takes and returns at most one note: a quiet aside, a concern, or
 * a hard blocker. Everything here is side-effect free so it can be tested
 * without a model or a running Pi session.
 */

import { readFileSync } from "node:fs";
import { readSettings, registerSettingValidator, updateSetting } from "./settings.ts";
import { isThinkingLevel, THINKING_LEVELS, thinkingLevelCompletions, type ThinkingLevelSetting } from "./thinking.ts";

export type AdvisorSeverity = "none" | "aside" | "concern" | "blocker";

export interface AdvisorConfig {
  /** Off by default: every reviewed turn costs one advisor model call. */
  enabled: boolean;
  /** `provider/model` spec. Unset means "use the session model". */
  model?: string;
  /** Notes below this severity are dropped. */
  minSeverity: AdvisorSeverity;
  /** Hard cap on notes per user request, including forced continuations. */
  maxNotesPerRun: number;
  /** Advisor model call timeout; a slow advisor never stalls the doer. */
  timeoutMs: number;
  /** Output budget for the advisor. */
  maxTokens: number;
  /** Reasoning level for the advisor call. Unset means "off", as before. */
  thinking?: ThinkingLevelSetting;
}

export const DEFAULT_ADVISOR_CONFIG: AdvisorConfig = {
  enabled: false,
  minSeverity: "aside",
  maxNotesPerRun: 3,
  timeoutMs: 8_000,
  maxTokens: 800,
};

const SEVERITY_RANK: Record<AdvisorSeverity, number> = {
  none: 0,
  aside: 1,
  concern: 2,
  blocker: 3,
};

const SEVERITIES = Object.keys(SEVERITY_RANK) as AdvisorSeverity[];

export function isAdvisorSeverity(value: unknown): value is AdvisorSeverity {
  return typeof value === "string" && SEVERITIES.includes(value as AdvisorSeverity);
}

export function severityRank(severity: AdvisorSeverity): number {
  return SEVERITY_RANK[severity];
}

export function meetsMinSeverity(severity: AdvisorSeverity, minSeverity: AdvisorSeverity): boolean {
  return severity !== "none" && severityRank(severity) >= severityRank(minSeverity);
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
  const thinking = isThinkingLevel(data.thinking) ? data.thinking : undefined;
  return {
    enabled: typeof data.enabled === "boolean" ? data.enabled : DEFAULT_ADVISOR_CONFIG.enabled,
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    minSeverity: isAdvisorSeverity(data.minSeverity)
      ? data.minSeverity
      : DEFAULT_ADVISOR_CONFIG.minSeverity,
    maxNotesPerRun: clampInt(data.maxNotesPerRun, DEFAULT_ADVISOR_CONFIG.maxNotesPerRun, 0, 10),
    timeoutMs: clampInt(data.timeoutMs, DEFAULT_ADVISOR_CONFIG.timeoutMs, 1_000, 120_000),
    maxTokens: clampInt(data.maxTokens, DEFAULT_ADVISOR_CONFIG.maxTokens, 64, 4_000),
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
 * Build the `pi.appendUsage` record for one advisor call. The advisor talks to
 * its model out of band, so the session's own messages never carry this spend;
 * without this record the meter, the footer cost and `/session` undercount it.
 * Returns `undefined` when the response carries no usage at all.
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

/**
 * Read the advisor config out of a Pi settings file. A missing file, invalid
 * JSON, or invalid fields all fall back to defaults instead of throwing: a
 * broken settings file must not stop Pi from starting.
 */
export function loadAdvisorConfigFromFile(path: string): AdvisorConfig {
  return parseAdvisorConfig(readSettings(path).advisor);
}

/**
 * Values that look wrong are reported once per session by the extension (see
 * `settingWarnings`) instead of silently falling back to a default.
 */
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
  if (data.thinking !== undefined && !isThinkingLevel(data.thinking)) {
    return `"thinking" must be one of ${THINKING_LEVELS.join(", ")}`;
  }
  if (data.minSeverity !== undefined && !isAdvisorSeverity(data.minSeverity)) {
    return '"minSeverity" must be one of none, aside, concern, blocker';
  }
  for (const key of ["maxNotesPerRun", "timeoutMs", "maxTokens"] as const) {
    if (data[key] !== undefined && typeof data[key] !== "number") {
      return `"${key}" must be a number`;
    }
  }
  return undefined;
});

/**
 * Persist the advisor config under `advisor`, preserving every other key.
 * Refuses to write when the existing file is not a JSON object, so a typo in
 * settings.json cannot silently wipe the rest of the user's configuration.
 * The write goes through the shared settings store, which is atomic and
 * serialized against other Pi sessions.
 */
export function saveAdvisorConfigToFile(path: string, config: AdvisorConfig): AdvisorSaveResult {
  const value: Record<string, unknown> = {
    enabled: config.enabled,
    minSeverity: config.minSeverity,
    maxNotesPerRun: config.maxNotesPerRun,
    timeoutMs: config.timeoutMs,
    maxTokens: config.maxTokens,
  };
  if (config.model) value.model = config.model;
  if (config.thinking) value.thinking = config.thinking;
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

// Values for subcommands that take an argument end with a space, so picking
// one immediately opens the completion list for its argument.
const ADVISOR_SUBCOMMANDS: readonly AdvisorCompletion[] = [
  { value: "on", label: "on", description: "Enable the advisor (persisted)" },
  { value: "off", label: "off", description: "Disable the advisor" },
  { value: "model ", label: "model", description: "Pick or set the advisor model" },
  { value: "thinking ", label: "thinking", description: "Set the advisor reasoning level" },
  { value: "min ", label: "min", description: "Drop notes below a severity" },
  { value: "status", label: "status", description: "Show advisor status" },
  { value: "help", label: "help", description: "Show /advisor usage" },
];

const SEVERITY_COMPLETIONS: readonly AdvisorCompletion[] = [
  { value: "min aside", label: "aside", description: "Show every note" },
  { value: "min concern", label: "concern", description: "Only risks and blockers" },
  { value: "min blocker", label: "blocker", description: "Only hard blockers" },
];

/**
 * Tab completion for `/advisor`. Mirrors `/review`'s completion shape: the
 * first token completes subcommands, later tokens complete their arguments.
 */
export function buildAdvisorCompletions(
  prefix: string,
  models: readonly ModelCandidateLike[] = [],
): AdvisorCompletion[] | null {
  const trimmed = prefix.trimStart();
  const firstSpace = trimmed.search(/\s/);
  if (firstSpace === -1) {
    const lower = trimmed.toLowerCase();
    // Once a subcommand with arguments is complete ("min", "model"), offer its
    // arguments instead of the subcommand again, so picking it from the list
    // leads straight to aside/concern/blocker or the model list.
    if (lower === "min" || lower === "model" || lower === "thinking") {
      return buildAdvisorCompletions(`${lower} `, models);
    }
    const matches = ADVISOR_SUBCOMMANDS.filter((item) => item.value.startsWith(lower));
    return matches.length > 0 ? matches.map((item) => ({ ...item })) : null;
  }

  const command = trimmed.slice(0, firstSpace).toLowerCase();
  const rest = trimmed.slice(firstSpace).trimStart();
  const lowerRest = rest.toLowerCase();

  if (command === "thinking") {
    const items = thinkingLevelCompletions(lowerRest, "thinking ");
    return items.length > 0 ? items : null;
  }

  if (command === "min") {
    const items = SEVERITY_COMPLETIONS.filter((item) => item.label.startsWith(lowerRest));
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

export interface AdvisorToolUse {
  name: string;
  /** One-line description: path, command, pattern. */
  summary: string;
  isError: boolean;
  /** Truncated result text. */
  result: string;
}

export interface AdvisorTurnInput {
  /** The user request that started the run, if known. */
  userRequest?: string;
  assistantText: string;
  toolUses: AdvisorToolUse[];
  /** Tool calls from earlier turns of the same run, oldest first. */
  priorToolUses?: AdvisorToolUse[];
  cwd: string;
}

/** How many earlier tool calls of a run the advisor sees in each digest. */
export const ADVISOR_PRIOR_TOOL_LIMIT = 15;

function truncate(text: string, maxChars: number): string {
  const collapsed = text.replace(/\r\n/g, "\n").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars)}… [truncated ${collapsed.length - maxChars} chars]`;
}

function stringField(input: unknown, keys: readonly string[]): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const data = input as Record<string, unknown>;
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Turn a tool call into one line the advisor can reason about without the full
 * transcript. Known tools get their salient argument; anything else falls back
 * to compact JSON.
 */
export function summarizeToolInput(toolName: string, input: unknown, maxChars = 160): string {
  const path = stringField(input, ["path", "file_path", "filePath", "file"]);
  const command = stringField(input, ["command", "cmd"]);
  const pattern = stringField(input, ["pattern", "query", "regex"]);
  const url = stringField(input, ["url", "uri"]);

  switch (toolName) {
    case "review": {
      const data = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
      const steer = typeof data.steer === "string" ? data.steer.trim() : undefined;
      const target = typeof data.target === "string" ? data.target.trim() : undefined;
      const focus = typeof data.focus === "string" ? data.focus.trim() : undefined;
      if (steer) return truncate(`steer: ${steer}`, maxChars);
      if (target) return truncate(focus ? `${target} (focus: ${focus})` : target, maxChars);
      break;
    }
    case "bash":
    case "shell":
      if (command) return truncate(command, maxChars);
      break;
    case "read":
    case "edit":
    case "write":
    case "multi_edit":
    case "notebook_edit":
      if (path) return truncate(path, maxChars);
      break;
    case "grep":
      if (pattern) return path ? `/${truncate(pattern, 60)}/ in ${path}` : `/${truncate(pattern, 60)}/`;
      break;
    case "find":
    case "glob":
      if (pattern) return path ? `${truncate(pattern, 60)} in ${path}` : truncate(pattern, maxChars);
      break;
    case "ls":
      if (path) return truncate(path, maxChars);
      break;
    case "fetch":
      if (url) return truncate(url, maxChars);
      break;
    default:
      break;
  }

  const fromCommand = command ?? path ?? pattern ?? url;
  if (fromCommand) return truncate(fromCommand, maxChars);
  try {
    return truncate(JSON.stringify(input ?? {}), maxChars);
  } catch {
    return "(unserializable input)";
  }
}

export function summarizeToolResult(content: string, maxChars = 600): string {
  const text = content.replace(/\r\n/g, "\n").trim();
  if (!text) return "(empty)";
  return truncate(text, maxChars);
}

/**
 * The digest the advisor sees. Deliberately small: the advisor gets what the
 * doer *did*, not the doer's whole context, so it can catch what was skipped.
 */
export function buildTurnDigest(turn: AdvisorTurnInput): string {
  const lines: string[] = [];
  lines.push(`Request: ${turn.userRequest?.trim() || "(unknown)"}`);
  lines.push(`Working directory: ${turn.cwd}`);
  lines.push("");
  if (turn.toolUses.length === 0) {
    lines.push("Tools this turn: (none)");
  } else {
    lines.push("Tools this turn:");
    turn.toolUses.forEach((tool, index) => {
      const status = tool.isError ? "ERROR" : "ok";
      lines.push(`${index + 1}. ${tool.name} ${tool.summary} [${status}]`);
      lines.push(`   result: ${tool.result}`);
    });
  }
  const prior = turn.priorToolUses ?? [];
  if (prior.length > 0) {
    lines.push("");
    lines.push(`Earlier tool calls this run (last ${Math.min(prior.length, ADVISOR_PRIOR_TOOL_LIMIT)}, oldest first):`);
    prior.slice(-ADVISOR_PRIOR_TOOL_LIMIT).forEach((tool) => {
      const status = tool.isError ? "ERROR" : "ok";
      lines.push(`- ${tool.name} ${tool.summary} [${status}]`);
    });
  }
  lines.push("");
  lines.push("Assistant said:");
  lines.push(turn.assistantText.trim() || "(nothing)");
  return lines.join("\n");
}

export const ADVISOR_SYSTEM_PROMPT = readFileSync(new URL("../advisor.md", import.meta.url), "utf8").trim();

export interface AdvisorPromptInput {
  digest: string;
  /** Earlier notes in this run, oldest first, for continuity. */
  previousNotes?: readonly string[];
}

export function buildAdvisorPrompt(input: AdvisorPromptInput): { systemPrompt: string; prompt: string } {
  const parts: string[] = [];
  if (input.previousNotes && input.previousNotes.length > 0) {
    parts.push("Notes you already gave in this run:");
    for (const note of input.previousNotes) parts.push(`- ${note}`);
    parts.push("Do not repeat them. If the doer addressed one, say nothing about it.");
    parts.push("");
  }
  parts.push("Turn digest:");
  parts.push(input.digest);
  parts.push("");
  parts.push('Respond with the JSON object only.');
  return { systemPrompt: ADVISOR_SYSTEM_PROMPT, prompt: parts.join("\n") };
}

export interface AdvisorNote {
  severity: AdvisorSeverity;
  note: string;
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const withoutOpening = trimmed.replace(/^```[a-zA-Z]*\s*\n?/, "");
  return withoutOpening.replace(/\n?```\s*$/, "").trim();
}

/**
 * Parse the advisor's answer. Accepts a bare JSON object, a fenced one, or a
 * chatty answer that contains one. A plain-text answer that is not JSON is
 * kept as an "aside" so a model that ignores the format still gets heard
 * quietly instead of silently dropping a possible blocker.
 */
export function parseAdvisorResponse(raw: string): AdvisorNote | undefined {
  const text = stripCodeFence(raw ?? "");
  if (!text) return undefined;

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    const candidate = text.slice(start, end + 1);
    try {
      const parsed = JSON.parse(candidate) as { severity?: unknown; note?: unknown };
      const severity = typeof parsed.severity === "string" ? parsed.severity.trim().toLowerCase() : "";
      const note = typeof parsed.note === "string" ? parsed.note.trim() : "";
      if (isAdvisorSeverity(severity)) {
        if (severity === "none" || !note) return { severity: "none", note: "" };
        return { severity, note: truncate(note, 400) };
      }
    } catch {
      // Fall through to the plain-text path.
    }
  }

  if (/^none\b/i.test(text) || /^nothing\b/i.test(text)) {
    return { severity: "none", note: "" };
  }
  return { severity: "aside", note: truncate(text, 400) };
}

/**
 * Only notes that ask for an answer force a doer turn. An aside rides along in
 * the context without spending a request on something the doer may ignore.
 */
export function shouldForceTurn(severity: AdvisorSeverity, canForce: boolean): boolean {
  return canForce && severity !== "aside";
}

/** The text injected into the doer's context. */
export function formatAdvisorNote(note: AdvisorNote): string {
  if (note.severity === "none") return "";
  if (note.severity === "blocker") {
    return `[advisor · blocker] ${note.note}\n\nStop and resolve this, or state in one line why it does not apply.`;
  }
  if (note.severity === "concern") {
    return `[advisor · concern] ${note.note}\n\nAddress it, or say in one line why you won't.`;
  }
  return `[advisor] ${note.note}`;
}

/**
 * Loop guard. A note with `continue: true` makes the doer answer immediately;
 * that answer is itself a turn. Without a guard the advisor would review its
 * own effect forever, so a turn with no tool calls that directly follows a
 * note is never reviewed.
 */
export function isBackgroundReviewToolUse(tool: AdvisorToolUse): boolean {
  if (tool.name !== "review" || tool.isError) return false;
  return /^(Review started in the background|Steering message delivered)/i.test(tool.result);
}

export class AdvisorSessionState {
  private turnIndex = -1;
  private notesThisRun = 0;
  private lastNoteTurn = -1;
  private runToolUses: AdvisorToolUse[] = [];

  /** New user prompt: a new run, counters reset. */
  startRun(): void {
    this.notesThisRun = 0;
    this.lastNoteTurn = -1;
    this.runToolUses = [];
  }

  nextTurn(): number {
    this.turnIndex += 1;
    return this.turnIndex;
  }

  /** Tool calls already recorded for this run, oldest first. */
  priorToolUses(): AdvisorToolUse[] {
    return [...this.runToolUses];
  }

  /** Record a completed turn's tool calls so later digests can show them. */
  recordToolUses(uses: AdvisorToolUse[]): void {
    if (uses.length === 0) return;
    this.runToolUses.push(...uses);
    const overflow = this.runToolUses.length - ADVISOR_PRIOR_TOOL_LIMIT;
    if (overflow > 0) this.runToolUses.splice(0, overflow);
  }

  shouldReview(input: {
    turnIndex: number;
    hadToolCalls: boolean;
    assistantTextLength: number;
    toolUses?: readonly AdvisorToolUse[];
  }): boolean {
    if (!input.hadToolCalls && this.lastNoteTurn === input.turnIndex - 1) return false;
    if (input.toolUses && input.toolUses.length > 0) {
      const onlyBackgroundReview = input.toolUses.every(isBackgroundReviewToolUse);
      if (onlyBackgroundReview) return false;
    }
    if (input.hadToolCalls) return true;
    return input.assistantTextLength >= 120;
  }

  canForceTurn(maxNotesPerRun: number): boolean {
    return this.notesThisRun < maxNotesPerRun;
  }

  recordNote(turnIndex: number): void {
    this.notesThisRun += 1;
    this.lastNoteTurn = turnIndex;
  }

  get notesInRun(): number {
    return this.notesThisRun;
  }
}
