/**
 * Thinking-level helpers shared by the advisor and reviewer commands. Kept free
 * of runtime host imports so it can be unit tested; the picker only uses types.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

/** Mirrors Pi's ThinkingLevel. Listed here so settings parsing needs no Pi import. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevelSetting = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevelSetting {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export type ThinkingArgResult =
  | { ok: true; level: ThinkingLevelSetting | undefined }
  | { ok: false; error: string };

/**
 * Parse `<level>` or a clear word. `level: undefined` means "unset", which each
 * caller maps to its own default (session level or "off").
 */
export function parseThinkingLevelArg(raw: string): ThinkingArgResult {
  const value = raw.trim().toLowerCase();
  if (["clear", "default", "reset", "none"].includes(value)) return { ok: true, level: undefined };
  if (isThinkingLevel(value)) return { ok: true, level: value };
  return { ok: false, error: `Unknown thinking level "${raw.trim()}". Use one of: ${THINKING_LEVELS.join(", ")}.` };
}

/**
 * Tab completions for a thinking-level argument. `filter` is the partial word
 * typed so far; `valuePrefix` is the text kept before the level in each value.
 */
export function thinkingLevelCompletions(
  filter: string,
  valuePrefix: string,
): Array<{ value: string; label: string }> {
  const lower = filter.trim().toLowerCase();
  return ["clear", ...THINKING_LEVELS]
    .filter((level) => level.startsWith(lower))
    .map((level) => ({ value: `${valuePrefix}${level}`, label: level }));
}

export type ThinkingPick = { cancelled: true } | { cancelled: false; level: ThinkingLevelSetting | undefined };

/**
 * Pick a thinking level from a list. The first entry clears the setting, with
 * `clearLabel` describing what that means for this caller.
 */
export async function selectThinkingLevel(
  ctx: ExtensionCommandContext,
  options: { title: string; current: ThinkingLevelSetting | undefined; clearLabel: string },
): Promise<ThinkingPick> {
  const clearText = options.current === undefined ? `${options.clearLabel} (current)` : options.clearLabel;
  const labels: string[] = [clearText];
  const byLabel = new Map<string, ThinkingLevelSetting | undefined>([[clearText, undefined]]);
  for (const level of THINKING_LEVELS) {
    const label = level === options.current ? `${level} (current)` : level;
    labels.push(label);
    byLabel.set(label, level);
  }
  const chosen = await ctx.ui.select(options.title, labels);
  if (!chosen || !byLabel.has(chosen)) return { cancelled: true };
  return { cancelled: false, level: byLabel.get(chosen) };
}
