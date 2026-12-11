import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ADVISOR_CONFIG,
  buildAdvisorCompletions,
  buildAdvisorUsageRecord,
  isAdvisorReviewMode,
  isAdvisorSeverity,
  loadAdvisorConfigFromFile,
  meetsMinSeverity,
  parseAdvisorConfig,
  parseSyncBacklog,
  saveAdvisorConfigToFile,
} from "../extensions/lib/advisor/config.ts";
import { readSettings, settingWarnings } from "../extensions/lib/settings.ts";

describe("advisor/config", () => {
  it("parses defaults and boolean shorthand", () => {
    assert.deepEqual(parseAdvisorConfig(undefined), DEFAULT_ADVISOR_CONFIG);
    assert.deepEqual(parseAdvisorConfig(true), { ...DEFAULT_ADVISOR_CONFIG, enabled: true });
    assert.deepEqual(parseAdvisorConfig(false), { ...DEFAULT_ADVISOR_CONFIG, enabled: false });
  });

  it("parses all 7 Phase 1 settings and clamps out-of-range values", () => {
    const parsed = parseAdvisorConfig({
      enabled: true,
      model: "anthropic/claude-sonnet-4-5",
      minSeverity: "concern",
      reviewMode: "agent-end",
      reviewInterval: 999,
      continueSeverity: "blocker",
      immuneTurns: -5,
      syncBacklog: "3",
      maxNotesPerUpdate: 0,
      includeReasoning: false,
      timeoutMs: 500,
      maxStepsPerReview: 100,
    });

    assert.equal(parsed.enabled, true);
    assert.equal(parsed.model, "anthropic/claude-sonnet-4-5");
    assert.equal(parsed.minSeverity, "concern");
    assert.equal(parsed.reviewMode, "agent-end");
    assert.equal(parsed.reviewInterval, 20);
    assert.equal(parsed.continueSeverity, "blocker");
    assert.equal(parsed.immuneTurns, 0);
    assert.equal(parsed.syncBacklog, 3);
    assert.equal(parsed.maxNotesPerUpdate, 1);
    assert.equal(parsed.includeReasoning, false);
    assert.equal(parsed.timeoutMs, 2_000);
    assert.equal(parsed.maxStepsPerReview, 24);
  });

  it("rejects old 'aside' severity and falls back to defaults", () => {
    assert.equal(isAdvisorSeverity("aside"), false);
    assert.equal(isAdvisorSeverity("nit"), true);
    assert.equal(isAdvisorReviewMode("turn"), true);
    assert.equal(isAdvisorReviewMode("agent-end"), true);
    assert.equal(isAdvisorReviewMode("invalid"), false);
    assert.equal(parseSyncBacklog("strict"), "strict");
    assert.equal(parseSyncBacklog(5), 5);
    assert.equal(parseSyncBacklog(2), undefined);

    const parsed = parseAdvisorConfig({ minSeverity: "aside", syncBacklog: 99 });
    assert.equal(parsed.minSeverity, "nit");
    assert.equal(parsed.syncBacklog, "off");
  });

  it("ranks severities properly", () => {
    assert.equal(meetsMinSeverity("nit", "nit"), true);
    assert.equal(meetsMinSeverity("nit", "concern"), false);
    assert.equal(meetsMinSeverity("concern", "concern"), true);
    assert.equal(meetsMinSeverity("blocker", "concern"), true);
    assert.equal(meetsMinSeverity("concern", "blocker"), false);
  });

  it("saves and reloads config via settings.ts without clobbering sibling keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "advisor-cfg-"));
    try {
      const path = join(dir, "settings.json");
      writeFileSync(path, JSON.stringify({ otherKey: "keep-me" }));

      const next = {
        ...DEFAULT_ADVISOR_CONFIG,
        enabled: true,
        model: "openai/gpt-5",
        reviewMode: "agent-end" as const,
        syncBacklog: "strict" as const,
      };
      const saved = saveAdvisorConfigToFile(path, next);
      assert.equal(saved.ok, true);

      const raw = readSettings(path);
      assert.equal(raw.otherKey, "keep-me");
      assert.deepEqual(loadAdvisorConfigFromFile(path), next);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits settingWarnings on invalid advisor fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "advisor-warn-"));
    try {
      const path = join(dir, "settings.json");
      writeFileSync(path, JSON.stringify({ advisor: { syncBacklog: "invalid" } }));
      const warnings = settingWarnings(["advisor"], path);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /syncBacklog/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds usage records when usage is present", () => {
    assert.equal(buildAdvisorUsageRecord({}, { provider: "p", id: "m" }), undefined);
    const rec = buildAdvisorUsageRecord(
      { usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.001 } } },
      { provider: "anthropic", id: "claude-sonnet" },
      "turn 2",
    );
    assert.deepEqual(rec, {
      kind: "advisor",
      provider: "anthropic",
      model: "claude-sonnet",
      usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.001 } },
      note: "turn 2",
    });
  });

  it("completes /advisor subcommands and arguments", () => {
    const root = buildAdvisorCompletions("") ?? [];
    const labels = root.map((c) => c.label);
    assert.ok(labels.includes("mode"));
    assert.ok(labels.includes("sync"));
    assert.ok(labels.includes("min"));

    const minItems = buildAdvisorCompletions("min ") ?? [];
    assert.deepEqual(
      minItems.map((c) => c.label),
      ["nit", "concern", "blocker"],
    );

    const modeItems = buildAdvisorCompletions("mode ") ?? [];
    assert.deepEqual(
      modeItems.map((c) => c.label),
      ["turn", "agent-end"],
    );

    const syncItems = buildAdvisorCompletions("sync ") ?? [];
    assert.deepEqual(
      syncItems.map((c) => c.label),
      ["off", "1", "3", "5", "strict"],
    );

    const modelItems = buildAdvisorCompletions("model son", [
      { provider: "anthropic", id: "sonnet-4" },
      { provider: "openai", id: "gpt-5" },
    ]) ?? [];
    assert.deepEqual(
      modelItems.map((c) => c.value),
      ["model anthropic/sonnet-4"],
    );
  });
});
