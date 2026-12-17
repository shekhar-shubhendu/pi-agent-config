import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { MEMORY_DEFAULTS } from "../extensions/lib/memory/config.ts";
import { resolveProject } from "../extensions/lib/memory/project.ts";
import { validateCandidate } from "../extensions/lib/memory/records.ts";
import { recallSelection } from "../extensions/lib/memory/retrieval.ts";
import { MemoryStore } from "../extensions/lib/memory/store.ts";
import { cases, observations } from "./fixtures/memory-recall.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-recall-quality-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, "recall.db");
  const store = new MemoryStore(database, resolveProject(dir));
  // Close in the runner's finally block, before the directory cleanup runs.
  return { store, database };
}

const source = { type: "manual", session: "recall-fixture" } as const;
function save(store: MemoryStore, entry: unknown) {
  const candidate = validateCandidate(entry);
  const { memory, duplicate } = store.save(candidate, source, MEMORY_DEFAULTS.maxMemoriesPerProject, store.plan(candidate));
  assert.equal(duplicate, false, `duplicate fixture entry: ${candidate.key}`);
  return memory;
}

for (const mode of ["FTS5", "keyword fallback"]) {
  test(`query recall evaluation (${mode})`, (t) => {
    const { store, database } = fixture(t);
    try {
      if (mode === "FTS5" && !store.fts) return t.skip("SQLite build does not provide FTS5");
      if (mode === "keyword fallback") Reflect.set(store, "fts", false);
      const entries = new Map(observations.map(entry => [entry.key, save(store, entry)]));
      const archived = entries.get("payments.archived")!;
      const expired = entries.get("build.expired")!;
      // Seed historical state directly: the current save path cannot create an archived row.
      const db = new DatabaseSync(database);
      try {
        db.prepare("UPDATE memories SET archived_into = ? WHERE id = ?")
          .run(entries.get("payments.retry")!.id, archived.id);
      } finally {
        db.close();
      }
      assert.equal(store.get(archived.id)?.archivedInto, entries.get("payments.retry")!.id);
      assert.ok(store.pin(expired.id, true), "expiry applies even to pins");

      const regressions: string[] = [];
      for (const { name, query, expected, pin, enforce, toleratedExtras = [] } of cases) {
        const pinEntry = pin && entries.get(pin)!;
        if (pinEntry) assert.ok(store.pin(pinEntry.id, true));
        const { selected, text } = recallSelection(store, query, MEMORY_DEFAULTS);
        if (pinEntry) assert.ok(store.pin(pinEntry.id, false));

        const ids = [...(text ?? "").matchAll(/<memory category="[^"]*" id="(\d+)"/g)].map(match => Number(match[1]));
        assert.deepEqual(ids, selected.map(row => row.id), `${name}: serialized selection`);
        assert.ok(!ids.includes(archived.id) && !ids.includes(expired.id), `${name}: stale observation selected`);
        assert.ok(ids.length <= MEMORY_DEFAULTS.maxRecallItems, `${name}: item budget exceeded`);
        assert.ok(Buffer.byteLength(text ?? "") <= MEMORY_DEFAULTS.maxRecallTokens, `${name}: byte budget exceeded`);
        assert.equal(Boolean(text), ids.length > 0, `${name}: an empty selection should not inject a block`);

        const pins = selected.filter(row => row.pinned).map(row => row.key);
        assert.deepEqual(pins, pin ? [pin] : [], `${name}: essential pins`);
        const actual = selected.filter(row => !row.pinned).map(row => row.key);
        const missing = expected.filter(key => !actual.includes(key));
        const extra = actual.filter(key => !expected.includes(key));
        const preferredFirst = expected.length ? actual[0] === expected[0] : actual.length === 0;
        const newExtras = extra.filter(key => !toleratedExtras.includes(key));
        if (enforce && (missing.length || newExtras.length || (expected.length > 0 && !preferredFirst))) {
          regressions.push(name);
        }
        t.diagnostic(`${name}: selected=${actual.join(",") || "–"}; missed=${missing.join(",") || "–"}; unwanted=${extra.join(",") || "–"}; preferred-first=${preferredFirst}; pins=${pins.join(",") || "–"}`);
      }

      // Short and long matching observations exercise each default limit independently.
      for (const summary of ["Xenon check", `Nebula ${"&".repeat(60)}`]) {
        const prefix = summary.includes("&") ? "escaped" : "short";
        for (let i = 0; i < MEMORY_DEFAULTS.maxRecallItems + 2; i++) {
          save(store, { key: `budget.${prefix}.${i}`, title: `${prefix} ${i}`,
            summary: `${summary} ${i}` });
        }
        const { text, selected, budgetExcluded } = recallSelection(store, summary.split(" ")[0], MEMORY_DEFAULTS);
        assert.ok(text && budgetExcluded.length > 0, `${prefix}: budget limits were exercised`);
        assert.ok(Buffer.byteLength(text) <= MEMORY_DEFAULTS.maxRecallTokens);
        if (prefix === "short") assert.equal(selected.length, MEMORY_DEFAULTS.maxRecallItems);
        else assert.ok(selected.length < MEMORY_DEFAULTS.maxRecallItems, "escaped summaries hit the byte limit before the item limit");
      }
      assert.deepEqual(regressions, [], "enforced recall cases should select the expected observations");
    } finally {
      store.close();
    }
  });
}
