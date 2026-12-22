/**
 * Pure helpers for the FreeHand-like mode: entry sizing, the per-turn meter,
 * and the persisted `freehand` setting. Everything here is side-effect free so
 * it can be tested without a running Pi session.
 */

export interface SessionEntryLike {
  id?: string;
  type?: string;
  customType?: string;
  message?: { role?: string; content?: unknown; toolCallId?: string };
  targetId?: string;
  replacement?: { content?: unknown } | null;
  content?: unknown;
  summary?: string;
  data?: unknown;
}

/** Tools hidden while the mode is on, unless `freehand.hideTools` overrides them. */
export const DEFAULT_HIDE_TOOLS = ["read", "edit", "write"];

export interface FreeHandSettings {
  enabled: boolean;
  /** Tool names withdrawn while the mode is on. */
  hideTools: string[];
}

/**
 * `freehand` is stored as a bare boolean by default, but also accepts an object
 * so `hideTools` can travel with it.
 */
export function parseFreeHandSettings(value: unknown): FreeHandSettings {
  if (typeof value === "boolean") return { enabled: value, hideTools: [...DEFAULT_HIDE_TOOLS] };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const data = value as Record<string, unknown>;
    const hideTools = Array.isArray(data.hideTools)
      ? data.hideTools
          .filter((name): name is string => typeof name === "string" && name.trim() !== "")
          .map((name) => name.trim())
      : [...DEFAULT_HIDE_TOOLS];
    return { enabled: typeof data.enabled === "boolean" ? data.enabled : true, hideTools };
  }
  return { enabled: true, hideTools: [...DEFAULT_HIDE_TOOLS] };
}

/** JSON value to persist for these settings, keeping the bare-boolean shape when possible. */
export function serializeFreeHandSettings(settings: FreeHandSettings): unknown {
  const hideTools = settings.hideTools.length === 0 ? DEFAULT_HIDE_TOOLS : settings.hideTools;
  if (hideTools.join(",") === DEFAULT_HIDE_TOOLS.join(",")) return settings.enabled;
  return { enabled: settings.enabled, hideTools };
}

/** Flatten an entry's content to plain text, the unit every estimate is based on. */
export function entryText(entry: SessionEntryLike): string {
  const msg = (entry?.message ?? entry) as Record<string, unknown>;
  let content = msg?.content ?? entry?.content;
  if (content === undefined && typeof entry?.summary === "string") content = entry.summary;
  if (content === undefined && entry?.data !== undefined) content = JSON.stringify(entry.data);
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = part as Record<string, unknown>;
        if (typeof p?.text === "string") return p.text;
        if (p?.type === "image") return "[image]";
        return JSON.stringify(p);
      })
      .join(" ");
  }
  if (content !== undefined && content !== null) return JSON.stringify(content);
  return JSON.stringify(msg ?? {});
}

export function entryRole(entry: SessionEntryLike): string {
  const msg = (entry?.message ?? entry) as Record<string, unknown>;
  return String(msg?.role ?? entry?.customType ?? entry?.type ?? "?");
}

/** Rough token estimate: ~4 characters per token, the usual rule of thumb. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function describeEntry(entry: SessionEntryLike): {
  id: string;
  role: string;
  tokens: number;
  preview: string;
} {
  const text = entryText(entry);
  return {
    id: entry.id ?? "?",
    role: entryRole(entry),
    tokens: estimateTokens(text),
    preview: text.replace(/\s+/g, " ").slice(0, 140),
  };
}

export type ListSort = "chronological" | "size";

export interface ListOptions {
  sort?: ListSort;
  /** Match `role` case-insensitively. */
  role?: string;
  /** Match entry type, custom type or role (case and separators ignored). */
  type?: string;
  minTokens?: number;
  limit?: number;
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[-_\s]/g, "");
}

export function entryMatchesType(entry: SessionEntryLike, type: string): boolean {
  const wanted = normalize(type);
  return [entry.type, entry.customType, entry.message?.role]
    .filter((value): value is string => typeof value === "string")
    .some((value) => normalize(value) === wanted);
}

/**
 * Render the entry list the model sees: id, role, estimated size and a short
 * preview, so it can pick what to prune instead of guessing from ids alone.
 */
export function listEntries(entries: readonly SessionEntryLike[], options: ListOptions = {}): string {
  let rows = entries.map((entry) => ({ entry, ...describeEntry(entry) }));
  if (options.role) {
    const role = options.role.toLowerCase();
    rows = rows.filter((row) => row.role.toLowerCase() === role);
  }
  if (options.type) rows = rows.filter((row) => entryMatchesType(row.entry, options.type!));
  if (options.minTokens !== undefined) rows = rows.filter((row) => row.tokens >= options.minTokens!);
  if (options.sort === "size") rows = [...rows].sort((a, b) => b.tokens - a.tokens);
  if (options.limit !== undefined && options.limit >= 0 && rows.length > options.limit) {
    rows = rows.slice(0, options.limit);
  }
  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  const header = `# ${rows.length} of ${entries.length} entries · ~${total} tokens (estimated)`;
  return [header, ...rows.map((row) => `${row.id}\t${row.role}\t${row.tokens}tok\t${row.preview}`)].join("\n");
}

/** Compact token counts: 950, 30.4k, 1.20M. */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "?";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) {
    const value = (tokens / 1000).toFixed(1);
    return `${value.endsWith(".0") ? value.slice(0, -2) : value}k`;
  }
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

/** Sub-cent amounts read as free at two decimals; say so instead of printing $0.00. */
export function formatCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return "<$0.01";
  return `$${cost.toFixed(2)}`;
}

export interface MeterInput {
  turnIndex: number;
  /** `null`/undefined when Pi cannot estimate the context yet. */
  tokens: number | null;
  contextWindow?: number;
  /** Pi usage excludes cache reads and writes from this input count. */
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  /** Cost of this turn, when the provider reported one. */
  turnCost?: number;
  /** Running cost of the whole run, so the meter does not reset every turn. */
  runCost?: number;
  elapsedMs: number;
  /** Percentage of the window above which the meter asks the model to prune. */
  pruneThresholdPercent?: number;
}

export const DEFAULT_PRUNE_THRESHOLD_PERCENT = 70;

/**
 * The per-turn line the model reads. Turns `/ 200k (15%)` is actionable, plain
 * `30393 tokens` is not: the model cannot tell whether that is 15% or 95% full.
 */
export function formatContextMeter(input: MeterInput): string {
  const parts = [`[harness] turn ${input.turnIndex}`];
  const percent =
    input.tokens != null && input.contextWindow && input.contextWindow > 0
      ? Math.round((input.tokens / input.contextWindow) * 100)
      : null;

  if (input.tokens == null) {
    parts.push("context ? tokens");
  } else if (percent !== null) {
    parts.push(`context ${formatTokenCount(input.tokens)} / ${formatTokenCount(input.contextWindow!)} (${percent}%)`);
  } else {
    parts.push(`context ${formatTokenCount(input.tokens)} tokens`);
  }

  if (input.inputTokens != null) {
    const total = input.inputTokens + (input.cacheReadTokens ?? 0) + (input.cacheWriteTokens ?? 0);
    const cache = input.cacheReadTokens != null || input.cacheWriteTokens != null
      ? ` (cache read ${formatTokenCount(input.cacheReadTokens ?? 0)}, write ${formatTokenCount(input.cacheWriteTokens ?? 0)})`
      : "";
    parts.push(`in ${formatTokenCount(total)}${cache} out ${formatTokenCount(input.outputTokens ?? 0)}`);
  }

  const turnCost = input.turnCost != null && input.turnCost > 0 ? input.turnCost : undefined;
  const runCost = input.runCost != null && input.runCost > 0 ? input.runCost : undefined;
  if (runCost !== undefined) {
    parts.push(`${turnCost !== undefined ? `${formatCost(turnCost)} turn · ` : ""}${formatCost(runCost)} run`);
  } else if (turnCost !== undefined) {
    parts.push(`${formatCost(turnCost)} turn`);
  }

  parts.push(`${(input.elapsedMs / 60_000).toFixed(1)} min elapsed`);

  const threshold = input.pruneThresholdPercent ?? DEFAULT_PRUNE_THRESHOLD_PERCENT;
  const meter = parts.join(" | ");
  if (percent !== null && percent >= threshold) {
    return `${meter}\n[harness] context is ${percent}% full; prune with the context tool (action=list, then action=edit or action=summarize)`;
  }
  return meter;
}

/**
 * Keep the head and tail of a long text and elide the middle. This is the
 * no-model fallback for `action=summarize`: the beginning usually holds the
 * request and the end holds the conclusion, which is where the value is.
 */
export function headTailDigest(text: string, headChars = 1200, tailChars = 800): string {
  const budget = headChars + tailChars + 40;
  if (text.length <= budget) return text;
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n… [elided ${omitted} chars] …\n${text.slice(-tailChars)}`;
}

/** Build the replacement text for `action=summarize` over a range of entries. */
export function digestEntries(
  entries: readonly SessionEntryLike[],
  options: { headChars?: number; tailChars?: number } = {},
): string {
  const joined = entries
    .map((entry) => `[${entryRole(entry)} ${entry.id ?? "?"}] ${entryText(entry)}`)
    .join("\n\n");
  return headTailDigest(joined, options.headChars, options.tailChars);
}

export type ContextContent = string | unknown[];
export interface QueuedEdit {
  targetId: string;
  replacement: ContextContent | null;
  /** Set on restore edits, so an undo is never logged as a new prunable batch. */
  undoOf?: number;
}

/** One applied prune batch, as stored in the session's `context_edit_log`. */
export interface ContextEditBatch {
  index: number;
  edits: Array<{ targetId: string; replacement: ContextContent | null; original?: string }>;
  undone: boolean;
}

export const CONTEXT_EDIT_LOG = "context_edit_log";

/** Read the applied batches back out of the session log. */
export function readEditBatches(entries: readonly SessionEntryLike[]): ContextEditBatch[] {
  const batches: ContextEditBatch[] = [];
  const undone = new Set<number>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== CONTEXT_EDIT_LOG) continue;
    const data = (entry.data ?? {}) as { edits?: unknown; undoOf?: unknown };
    if (typeof data.undoOf === "number") {
      undone.add(data.undoOf);
      continue;
    }
    if (!Array.isArray(data.edits)) continue;
    const edits = data.edits
      .filter((item): item is { targetId: string; replacement?: unknown; original?: unknown } => Boolean(item) && typeof (item as { targetId?: unknown }).targetId === "string")
      .map((item) => ({
        targetId: item.targetId,
        replacement: typeof item.replacement === "string" ? item.replacement : null,
        ...(typeof item.original === "string" ? { original: item.original } : {}),
      }));
    batches.push({ index: batches.length, edits, undone: false });
  }
  for (const batch of batches) batch.undone = undone.has(batch.index);
  return batches;
}

/**
 * What to persist for an applied batch: the original text of each target is
 * captured now, because by the time the user asks to undo the entry may have
 * been compacted away and its text is gone from the session.
 * Restore edits are excluded: logging them would create a batch that the next
 * undo would "restore" again, making undo a no-op after the first call.
 */
export function decorateEditsForLog(
  edits: readonly QueuedEdit[],
  sessionEntries: readonly SessionEntryLike[],
): ContextEditBatch["edits"] {
  return edits
    .filter((edit) => edit.undoOf === undefined)
    .map((edit) => {
      const source = sessionEntries.find((entry) => entry.id === edit.targetId);
      const original = source ? entryText(source) : "";
      return {
        targetId: edit.targetId,
        replacement: edit.replacement,
        ...(original ? { original } : {}),
      };
    });
}

export type UndoPlan =
  | { kind: "none" }
  | { kind: "empty"; batch: number }
  | { kind: "restore"; batch: number; edits: QueuedEdit[]; skipped: number };

/**
 * Plan the undo of the newest batch that is not already undone. Entries whose
 * original text survived are restored; a batch that restores nothing is
 * reported instead of being marked undone and silently doing nothing.
 */
export function planUndo(
  batches: readonly ContextEditBatch[],
  sessionEntries: readonly SessionEntryLike[],
): UndoPlan {
  const batch = [...batches].reverse().find((candidate) => !candidate.undone && candidate.edits.length > 0);
  if (!batch) return { kind: "none" };
  const edits: QueuedEdit[] = [];
  for (const edit of batch.edits) {
    const source = sessionEntries.find((entry) => entry.id === edit.targetId);
    const sourceContent = source?.message?.content;
    const replacement = source
      ? (Array.isArray(sourceContent) ? sourceContent : entryText(source))
      : edit.original;
    if (replacement === undefined) continue;
    edits.push({ targetId: edit.targetId, replacement, undoOf: batch.index });
  }
  if (edits.length === 0) return { kind: "empty", batch: batch.index };
  return { kind: "restore", batch: batch.index, edits, skipped: batch.edits.length - edits.length };
}

function toolCallIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    const block = part as { type?: unknown; id?: unknown } | null;
    return block?.type === "toolCall" && typeof block.id === "string" ? [block.id] : [];
  });
}
export type ContextEditCheck = { ok: true } | { ok: false; error: string };
/**
 * Validate the net effect of applied, queued and proposed edits before Pi
 * applies new ones. A tool result may be shortened, and an assistant message
 * with tool calls can be removed only together with every matching result.
 * Restores supply structured content, so an array can preserve original calls.
 */
export function validateContextEdits(
  entries: readonly SessionEntryLike[],
  edits: readonly Pick<QueuedEdit, "targetId" | "replacement">[],
): ContextEditCheck {
  const byId = new Map(entries.flatMap((entry) => entry.id ? [[entry.id, entry] as const] : []));
  const callsByEntry = new Map<string, string[]>();
  const ownerByCall = new Map<string, SessionEntryLike>();
  const resultsByCall = new Map<string, SessionEntryLike[]>();
  for (const entry of entries) {
    if (entry.message?.role === "assistant") {
      const calls = toolCallIds(entry.message.content);
      if (calls.length > 0) {
        callsByEntry.set(entry.id ?? "", calls);
        for (const call of calls) ownerByCall.set(call, entry);
      }
    }
    const callId = entry.message?.role === "toolResult" ? entry.message.toolCallId : undefined;
    if (typeof callId === "string") {
      resultsByCall.set(callId, [...(resultsByCall.get(callId) ?? []), entry]);
    }
  }
  const final = new Map<string, ContextContent | null>();
  for (const entry of entries) {
    if (entry.type !== "context_edit" || typeof entry.targetId !== "string") continue;
    if (entry.replacement === null) {
      final.set(entry.targetId, null);
    } else {
      const content = entry.replacement?.content;
      if (typeof content === "string" || Array.isArray(content)) final.set(entry.targetId, content);
    }
  }
  for (const edit of edits) final.set(edit.targetId, edit.replacement);
  const errors: string[] = [];
  for (const [targetId, replacement] of final) {
    const entry = byId.get(targetId);
    if (!entry) continue;
    const calls = callsByEntry.get(entry.id ?? targetId) ?? [];
    if (calls.length > 0) {
      if (typeof replacement === "string") {
        errors.push(`assistant message ${targetId} contains tool calls; remove the complete exchange with null replacements instead of replacing its text`);
        continue;
      }
      const preserved = new Set(Array.isArray(replacement) ? toolCallIds(replacement) : []);
      for (const callId of preserved) {
        if (!calls.includes(callId)) errors.push(`assistant message ${targetId} cannot introduce tool call ${callId}`);
      }
      for (const callId of calls) {
        if (preserved.has(callId)) continue;
        const results = resultsByCall.get(callId) ?? [];
        if (results.length === 0) {
          errors.push(`assistant message ${targetId} has an unfinished tool call ${callId}; it cannot be removed yet`);
          continue;
        }
        for (const result of results) {
          if (final.get(result.id ?? "") !== null) {
            errors.push(`assistant message ${targetId} and all results of its tool calls must be removed together; include tool result ${result.id} with null replacement`);
          }
        }
      }
    }
    if (entry.message?.role === "toolResult") {
      const callId = entry.message.toolCallId;
      const owner = typeof callId === "string" ? ownerByCall.get(callId) : undefined;
      if (!owner?.id) {
        errors.push(`tool result ${targetId} has no matching tool call in the session`);
        continue;
      }
      const ownerCallPreserved = !final.has(owner.id)
        ? true
        : Array.isArray(final.get(owner.id)) && toolCallIds(final.get(owner.id)).includes(callId!);
      if (replacement === null && ownerCallPreserved) {
        errors.push(`tool result ${targetId} cannot be removed without also removing assistant message ${owner.id} containing its tool call`);
      } else if (replacement !== null && !ownerCallPreserved) {
        errors.push(`tool result ${targetId} must be removed together with assistant message ${owner.id} because its tool call is removed`);
      }
    }
  }
  return errors.length > 0 ? { ok: false, error: errors.join("; ") } : { ok: true };
}
/** Human-readable summary of the prunes applied so far. */
export function formatEditBatches(batches: readonly ContextEditBatch[], limit = 5): string {
  if (batches.length === 0) return "No context edits yet.";
  const lines = batches.slice(-limit).map((batch) => {
    const removed = batch.edits.filter((edit) => edit.replacement === null).length;
    const replaced = batch.edits.length - removed;
    return `#${batch.index + 1} ${batch.undone ? "(undone) " : ""}${batch.edits.length} entries: ${removed} removed, ${replaced} replaced`;
  });
  return [`Context edit batches (newest last, ${batches.length} total):`, ...lines].join("\n");
}
