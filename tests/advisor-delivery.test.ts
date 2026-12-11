import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DeferredNoteQueue,
  deliveryChannelToSendOptions,
  formatAdvisoryXml,
  resolveAdvisorDeliveryChannel,
} from "../extensions/lib/advisor/delivery.ts";

describe("advisor/delivery", () => {
  it("withholds nit and concern mid-turn, but lets blocker steer immediately", () => {
    const base = {
      primaryMidTurn: true,
      primaryIdle: false,
      userAborted: false,
      immuneTurnsRemaining: 0,
      continueSeverity: "concern" as const,
    };
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "nit" }), "defer");
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "concern" }), "defer");
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "blocker" }), "steer");
  });

  it("applies immuneTurns cooldown to concern, but exempts blocker", () => {
    const base = {
      primaryMidTurn: false,
      primaryIdle: false,
      userAborted: false,
      immuneTurnsRemaining: 2,
      continueSeverity: "concern" as const,
    };
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "nit" }), "aside");
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "concern" }), "aside");
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "blocker" }), "steer");

    // Once cooldown expires, concern steers again.
    assert.equal(
      resolveAdvisorDeliveryChannel({ ...base, immuneTurnsRemaining: 0, severity: "concern" }),
      "steer",
    );
  });

  it("preserves without waking when user aborted (Esc)", () => {
    const base = {
      primaryMidTurn: false,
      primaryIdle: true,
      userAborted: true,
      immuneTurnsRemaining: 0,
      continueSeverity: "nit" as const,
    };
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "nit" }), "preserve");
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "concern" }), "preserve");
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "blocker" }), "preserve");
  });

  it("wakes idle agent only when severity >= continueSeverity", () => {
    const base = {
      primaryMidTurn: false,
      primaryIdle: true,
      userAborted: false,
      immuneTurnsRemaining: 0,
      continueSeverity: "concern" as const,
    };
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "nit" }), "preserve");
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "concern" }), "steer");
    assert.equal(resolveAdvisorDeliveryChannel({ ...base, severity: "blocker" }), "steer");
  });

  it("maps channels to Pi sendMessage options", () => {
    assert.deepEqual(deliveryChannelToSendOptions("steer"), {
      deliverAs: "steer",
      triggerTurn: true,
    });
    assert.deepEqual(deliveryChannelToSendOptions("aside"), {
      deliverAs: "followUp",
      triggerTurn: false,
    });
    assert.deepEqual(deliveryChannelToSendOptions("preserve"), {
      deliverAs: "nextTurn",
      triggerTurn: false,
    });
  });

  it("formats <advisory> XML with attribute escaping", () => {
    const xml = formatAdvisoryXml({
      advisorName: 'Arch "Core" & API',
      severity: "concern",
      turnsAgo: 2,
      note: "src/jobs.ts bypasses </advisory> & <tag>.",
    });
    assert.equal(
      xml,
      '<advisory advisor="Arch &quot;Core&quot; &amp; API" severity="concern" turns_ago="2" guidance="weigh, don\'t blindly obey">\nsrc/jobs.ts bypasses &lt;/advisory&gt; &amp; &lt;tag&gt;.\n</advisory>',
    );
  });

  it("supports deferred note displacement and flushing", () => {
    const queue = new DeferredNoteQueue();
    queue.push({ id: 1, severity: "nit", note: "old", reviewedTurn: 0 });
    queue.push({ id: 2, severity: "concern", note: "keep", reviewedTurn: 1 });
    assert.equal(queue.removeById(1), true);
    assert.equal(queue.removeById(99), false);
    const flushed = queue.flush();
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].id, 2);
    assert.equal(queue.size, 0);
  });
});
