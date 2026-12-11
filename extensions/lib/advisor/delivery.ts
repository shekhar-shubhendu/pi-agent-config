/**
 * advisor/delivery — delivery channel routing, mid-turn withholding, cooldown,
 * and `<advisory>` XML formatting.
 */

import { severityRank, type AdvisorSeverity } from "./config.ts";

export type AdvisorDeliveryChannel = "defer" | "steer" | "aside" | "preserve";

export interface DeliveryRoutingInput {
  severity: AdvisorSeverity;
  /** True while the primary agent is mid-turn (between turn_start and turn_end). */
  primaryMidTurn: boolean;
  /** True when the primary agent is currently idle (settled and not running). */
  primaryIdle: boolean;
  /** True if the user aborted the run (e.g. Esc). Never auto-resume. */
  userAborted: boolean;
  /** Remaining post-interrupt cooldown turns during which `concern` downgrades to `aside`. */
  immuneTurnsRemaining: number;
  /** Lowest severity that wakes an idle/finished primary agent. */
  continueSeverity: AdvisorSeverity;
}

export interface DeliveryMessageOptions {
  deliverAs: "steer" | "followUp" | "nextTurn";
  triggerTurn: boolean;
}

/**
 * Resolve how an accepted advisor note should be delivered to the primary agent.
 */
export function resolveAdvisorDeliveryChannel(input: DeliveryRoutingInput): AdvisorDeliveryChannel {
  // User cancelled via Esc: never wake or interrupt; preserve as passive card.
  if (input.userAborted) {
    return "preserve";
  }

  // Mid-turn withholding: only blockers interrupt in-flight turn work.
  if (input.primaryMidTurn && input.severity !== "blocker") {
    return "defer";
  }

  // Primary is idle (run settled): wake only if severity >= continueSeverity.
  if (input.primaryIdle) {
    return severityRank(input.severity) >= severityRank(input.continueSeverity)
      ? "steer"
      : "preserve";
  }

  // Primary is active (at turn boundary or mid-turn blocker):
  if (input.severity === "blocker") {
    return "steer";
  }

  if (input.severity === "concern") {
    return input.immuneTurnsRemaining > 0 ? "aside" : "steer";
  }

  // `nit` never interrupts.
  return "aside";
}

/**
 * Map a concrete delivery channel (`steer` | `aside` | `preserve`) to Pi's
 * `pi.sendMessage` delivery options.
 */
export function deliveryChannelToSendOptions(
  channel: Exclude<AdvisorDeliveryChannel, "defer">,
): DeliveryMessageOptions {
  switch (channel) {
    case "steer":
      return { deliverAs: "steer", triggerTurn: true };
    case "aside":
      return { deliverAs: "followUp", triggerTurn: false };
    case "preserve":
      return { deliverAs: "nextTurn", triggerTurn: false };
  }
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlBody(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export interface FormatAdvisoryXmlInput {
  severity: AdvisorSeverity;
  note: string;
  turnsAgo: number;
  advisorName?: string;
}

/**
 * Format an accepted advisor note as an XML `<advisory>` block injected into
 * the primary agent's transcript, escaping both attributes and body text so
 * embedded markup cannot break the advisory envelope.
 */
export function formatAdvisoryXml(input: FormatAdvisoryXmlInput): string {
  const attrs: string[] = [];
  if (input.advisorName) {
    attrs.push(`advisor="${escapeXmlAttr(input.advisorName)}"`);
  }
  attrs.push(`severity="${escapeXmlAttr(input.severity)}"`);
  attrs.push(`turns_ago="${Math.max(0, Math.round(input.turnsAgo))}"`);
  attrs.push(`guidance="weigh, don't blindly obey"`);
  return `<advisory ${attrs.join(" ")}>\n${escapeXmlBody(input.note.trim())}\n</advisory>`;
}

export interface DeferredAdvisorNote {
  id: number;
  severity: AdvisorSeverity;
  note: string;
  reviewedTurn: number;
}

/**
 * Holds `nit`/`concern` notes deferred while the primary agent is mid-turn,
 * supporting displacement by ID if the emission guard replaces a lower-severity
 * note within the same update cycle.
 */
export class DeferredNoteQueue {
  private items: DeferredAdvisorNote[] = [];

  push(item: DeferredAdvisorNote): void {
    this.items.push(item);
  }

  has(id: number): boolean {
    return this.items.some((item) => item.id === id);
  }

  removeById(id: number): boolean {
    const idx = this.items.findIndex((item) => item.id === id);
    if (idx === -1) return false;
    this.items.splice(idx, 1);
    return true;
  }

  flush(): DeferredAdvisorNote[] {
    if (this.items.length === 0) return [];
    const flushed = this.items;
    this.items = [];
    return flushed;
  }

  clear(): void {
    this.items = [];
  }

  get size(): number {
    return this.items.length;
  }
}
