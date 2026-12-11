/**
 * advisor/emission-guard — deterministic safety gate between `advise` and the
 * primary agent's message queues.
 *
 * Enforces:
 *   1. NFKC + lowercase + alphanumeric normalization
 *   2. Content-free filler phrase rejection
 *   3. `minSeverity` filtering
 *   4. Severity-aware deduplication (allows escalation nit -> concern -> blocker)
 *   5. Per-update budget (`maxNotesPerUpdate`) for non-blockers with higher-severity
 *      displacement of still-buffered notes (`blocker` is exempt).
 */

import { meetsMinSeverity, severityRank, type AdvisorSeverity } from "./config.ts";

export const ADVISOR_NOTE_MAX_CHARS = 800;

const CONTENT_FREE_PHRASES = new Set([
  "stop",
  "stop now",
  "done",
  "all done",
  "task complete",
  "task completed",
  "complete",
  "completed",
  "ok",
  "okay",
  "looks good",
  "looks good to me",
  "lgtm",
  "good",
  "fine",
  "no issue",
  "no issues",
  "no issues found",
  "no problems",
  "no problems found",
  "nothing",
  "nothing to report",
  "none",
  "all good",
  "carry on",
  "continue",
  "proceed",
]);

export function normalizeAdvisorNote(note: string): string {
  return note
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function isContentFreeNote(note: string): boolean {
  const normalized = normalizeAdvisorNote(note);
  if (!normalized) return true;
  if (CONTENT_FREE_PHRASES.has(normalized)) return true;
  return false;
}

export interface EmissionGuardConfig {
  minSeverity: AdvisorSeverity;
  maxNotesPerUpdate: number;
  /**
   * Optional predicate indicating whether a previously accepted note is still
   * buffered (and therefore eligible to be displaced). Defaults to `true`.
   */
  canDisplace?: (id: number) => boolean;
}

export interface GuardedAdvisorNote {
  id: number;
  severity: AdvisorSeverity;
  note: string;
  normalized: string;
}

export type EmissionDecision =
  | {
      accepted: true;
      entry: GuardedAdvisorNote;
      displacedId?: number;
    }
  | {
      accepted: false;
      reason: string;
    };

export class AdvisorEmissionGuard {
  /** Highest severity already emitted for each normalized note in the current run. */
  private emittedByNormalized = new Map<string, AdvisorSeverity>();
  /** Non-blocker notes accepted in the current review update cycle. */
  private updateNonBlockers: GuardedAdvisorNote[] = [];
  private nextId = 1;

  /** Start a new user run: clear per-run dedup history and update state. */
  startRun(): void {
    this.emittedByNormalized.clear();
    this.updateNonBlockers = [];
  }

  /** Start a new advisor review update cycle: reset per-update cap. */
  startUpdate(): void {
    this.updateNonBlockers = [];
  }

  evaluate(
    input: { note: string; severity: AdvisorSeverity },
    config: EmissionGuardConfig,
  ): EmissionDecision {
    const trimmed = input.note.replace(/\r\n/g, "\n").trim();
    const note =
      trimmed.length > ADVISOR_NOTE_MAX_CHARS
        ? `${trimmed.slice(0, ADVISOR_NOTE_MAX_CHARS)}…`
        : trimmed;

    if (isContentFreeNote(note)) {
      return {
        accepted: false,
        reason: "Rejected: note is empty or content-free. Only call advise with concrete, actionable findings.",
      };
    }

    if (!meetsMinSeverity(input.severity, config.minSeverity)) {
      return {
        accepted: false,
        reason: `Dropped: severity "${input.severity}" is below minSeverity "${config.minSeverity}".`,
      };
    }

    const normalized = normalizeAdvisorNote(note);
    const previousSeverity = this.emittedByNormalized.get(normalized);
    if (previousSeverity && severityRank(input.severity) <= severityRank(previousSeverity)) {
      return {
        accepted: false,
        reason: `Dropped: duplicate note already emitted at severity "${previousSeverity}".`,
      };
    }

    let displacedId: number | undefined;

    // Non-blocker notes are capped per update cycle; blockers are exempt.
    if (input.severity !== "blocker") {
      if (this.updateNonBlockers.length >= config.maxNotesPerUpdate) {
        const canDisplace = config.canDisplace ?? (() => true);
        let lowestIdx = -1;
        let lowestRank = severityRank(input.severity);
        for (let i = 0; i < this.updateNonBlockers.length; i++) {
          const candidate = this.updateNonBlockers[i];
          if (!canDisplace(candidate.id)) continue;
          const candidateRank = severityRank(candidate.severity);
          if (candidateRank < lowestRank) {
            lowestRank = candidateRank;
            lowestIdx = i;
          }
        }
        if (lowestIdx === -1) {
          return {
            accepted: false,
            reason: `Dropped: per-update non-blocker budget (${config.maxNotesPerUpdate}) reached.`,
          };
        }
        const [removed] = this.updateNonBlockers.splice(lowestIdx, 1);
        displacedId = removed.id;
      }
    }

    const entry: GuardedAdvisorNote = {
      id: this.nextId++,
      severity: input.severity,
      note,
      normalized,
    };

    this.emittedByNormalized.set(normalized, input.severity);
    if (input.severity !== "blocker") {
      this.updateNonBlockers.push(entry);
    }

    return {
      accepted: true,
      entry,
      ...(displacedId !== undefined ? { displacedId } : {}),
    };
  }
}
