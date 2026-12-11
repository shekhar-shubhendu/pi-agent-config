import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AdvisorEmissionGuard,
  isContentFreeNote,
  normalizeAdvisorNote,
} from "../extensions/lib/advisor/emission-guard.ts";

describe("advisor/emission-guard", () => {
  it("normalizes NFKC, case, and punctuation", () => {
    assert.equal(normalizeAdvisorNote("  Foo—Bar!!  Baz "), "foo bar baz");
    assert.equal(normalizeAdvisorNote("ＬＧＴＭ!"), "lgtm");
  });

  it("rejects empty and content-free filler phrases", () => {
    for (const phrase of ["", "   ", "LGTM!", "No issues.", "Done.", "Stop now", "Task complete", "ok"]) {
      assert.equal(isContentFreeNote(phrase), true, `expected content-free: ${phrase}`);
    }
    assert.equal(isContentFreeNote("src/auth.ts: token expiry check is inverted"), false);

    const guard = new AdvisorEmissionGuard();
    const res = guard.evaluate(
      { note: "Looks good to me!", severity: "nit" },
      { minSeverity: "nit", maxNotesPerUpdate: 4 },
    );
    assert.equal(res.accepted, false);
  });

  it("enforces minSeverity", () => {
    const guard = new AdvisorEmissionGuard();
    const dropped = guard.evaluate(
      { note: "src/a.ts: unused variable x", severity: "nit" },
      { minSeverity: "concern", maxNotesPerUpdate: 4 },
    );
    assert.equal(dropped.accepted, false);

    const kept = guard.evaluate(
      { note: "src/a.ts: null deref on user", severity: "concern" },
      { minSeverity: "concern", maxNotesPerUpdate: 4 },
    );
    assert.equal(kept.accepted, true);
  });

  it("deduplicates at same/lower severity but allows escalation", () => {
    const guard = new AdvisorEmissionGuard();
    const cfg = { minSeverity: "nit" as const, maxNotesPerUpdate: 4 };

    const first = guard.evaluate({ note: "src/db.ts: missing transaction!", severity: "nit" }, cfg);
    assert.equal(first.accepted, true);

    const dupSame = guard.evaluate({ note: "src/db.ts — missing transaction", severity: "nit" }, cfg);
    assert.equal(dupSame.accepted, false);

    const escalated = guard.evaluate({ note: "src/db.ts: missing transaction", severity: "concern" }, cfg);
    assert.equal(escalated.accepted, true);

    const downgraded = guard.evaluate({ note: "src/db.ts: missing transaction", severity: "nit" }, cfg);
    assert.equal(downgraded.accepted, false);

    // New run clears dedup history.
    guard.startRun();
    const fresh = guard.evaluate({ note: "src/db.ts: missing transaction", severity: "nit" }, cfg);
    assert.equal(fresh.accepted, true);
  });

  it("enforces maxNotesPerUpdate with higher-severity displacement and exempts blockers", () => {
    const guard = new AdvisorEmissionGuard();
    const cfg = { minSeverity: "nit" as const, maxNotesPerUpdate: 2 };

    const n1 = guard.evaluate({ note: "src/a.ts: nit one", severity: "nit" }, cfg);
    const n2 = guard.evaluate({ note: "src/b.ts: nit two", severity: "nit" }, cfg);
    assert.equal(n1.accepted, true);
    assert.equal(n2.accepted, true);

    // Another nit at capacity is dropped.
    const n3 = guard.evaluate({ note: "src/c.ts: nit three", severity: "nit" }, cfg);
    assert.equal(n3.accepted, false);

    // A concern displaces the first nit.
    const c1 = guard.evaluate({ note: "src/d.ts: real risk", severity: "concern" }, cfg);
    assert.equal(c1.accepted, true);
    if (c1.accepted && n1.accepted) {
      assert.equal(c1.displacedId, n1.entry.id);
    }

    // When canDisplace returns false (already delivered), displacement is denied.
    const guard2 = new AdvisorEmissionGuard();
    const sent = guard2.evaluate(
      { note: "src/x.ts: already delivered nit", severity: "nit" },
      { minSeverity: "nit", maxNotesPerUpdate: 1, canDisplace: () => false },
    );
    assert.equal(sent.accepted, true);
    const cannotDisplace = guard2.evaluate(
      { note: "src/y.ts: later concern", severity: "concern" },
      { minSeverity: "nit", maxNotesPerUpdate: 1, canDisplace: () => false },
    );
    assert.equal(cannotDisplace.accepted, false);

    // Blockers are always exempt from the per-update cap.
    const b1 = guard.evaluate({ note: "src/e.ts: drops prod table", severity: "blocker" }, cfg);
    assert.equal(b1.accepted, true);

    // Starting a new update resets the cap.
    guard.startUpdate();
    const n4 = guard.evaluate({ note: "src/f.ts: fresh nit", severity: "nit" }, cfg);
    assert.equal(n4.accepted, true);
  });
});
