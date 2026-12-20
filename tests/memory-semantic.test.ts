import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MEMORY_DEFAULTS, parseMemorySettings } from "../extensions/lib/memory/config.ts";
import { resolveProject } from "../extensions/lib/memory/project.ts";
import { validateCandidate } from "../extensions/lib/memory/records.ts";
import { recallSelection } from "../extensions/lib/memory/retrieval.ts";
import { SemanticRecall } from "../extensions/lib/memory/semantic.ts";
import { MemoryStore } from "../extensions/lib/memory/store.ts";
import { fakeHelper } from "./fixtures/memory-embedding-helper.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-semantic-"));
  mkdirSync(join(dir, "other"));
  const path = join(dir, "memory.db");
  const store = new MemoryStore(path, resolveProject(dir));
  const other = new MemoryStore(path, resolveProject(join(dir, "other")));
  t.after(() => { store.close(); other.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, path, store, other };
}
function save(store: MemoryStore, key: string, title: string) {
  const candidate = validateCandidate({ key, title, summary: title });
  return store.save(candidate, { type: "manual", session: "test" }, 500, store.plan(candidate)).memory;
}
const bytes = Buffer.alloc(8);
bytes.writeFloatLE(1);
const model = "test-model";

test("semantic recall is a global-only opt-in", () => {
  assert.equal(parseMemorySettings().global.semanticRecall, false);
  assert.equal(parseMemorySettings({ semanticRecall: true }).global.semanticRecall, true);
  assert.throws(() => parseMemorySettings({ semanticRecall: 1 }), /boolean/);
  assert.throws(() => parseMemorySettings({}, { semanticRecall: true }), /Unknown/);
});

test("the global semantic item cap defaults to two and validates its range", () => {
  assert.equal(parseMemorySettings().global.maxSemanticRecallItems, 2);
  assert.equal(parseMemorySettings({ maxSemanticRecallItems: 1 }).global.maxSemanticRecallItems, 1);
  assert.equal(parseMemorySettings({ maxSemanticRecallItems: 25 }).global.maxSemanticRecallItems, 25);
  for (const invalid of [0, 26, 1.5, "1"]) {
    assert.throws(() => parseMemorySettings({ maxSemanticRecallItems: invalid }), /integer from 1 to 25/);
  }
  assert.throws(() => parseMemorySettings({}, { maxSemanticRecallItems: 1 }), /Unknown/);
});

test("semantic cache scopes reads, rejects stale writes and removes deleted vectors", t => {
  const { path, store, other } = fixture(t);
  const saved = save(store, "cache.work", "Maintain CHANGELOG.md");
  const out = save(other, "cache.other", "Document known incidents");
  assert.deepEqual(store.cachedVectors(model, 0, 10), []);
  assert.deepEqual(store.missingVectors(model, 2, 10).map(row => row.id), [saved.id]);
  assert.equal(store.saveVector(model, out, bytes), false);
  assert.equal(store.saveVector(model, saved, bytes), true);
  assert.equal(store.cachedVectors(model, 0, 10).length, 1);
  assert.deepEqual(other.cachedVectors(model, 0, 10), []);
  assert.deepEqual(store.cachedVectors("changed-model", 0, 10), []);
  const updated = save(store, "cache.work", "Use GitHub Releases instead");
  assert.equal(updated.id, saved.id);
  assert.deepEqual(store.cachedVectors(model, 0, 10), []);
  assert.equal(store.saveVector(model, saved, bytes), false);
  assert.equal(store.saveVector(model, updated, bytes), true);
  assert.equal(store.forget(updated.id, updated.revision), true);
  const db = new DatabaseSync(path);
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM memory_vectors").get()?.n, 0); }
  finally { db.close(); }
});

test("hybrid recall preserves lexical priority, dedupe, and selection budgets", t => {
  const { store } = fixture(t);
  const exact = save(store, "build.gradle", "Run ./gradlew check");
  const notes = save(store, "release.notes", "Do not maintain CHANGELOG.md");
  const other = save(store, "release.tags", "Version tagging");
  const third = save(store, "release.cdn", "Static assets");
  const hits = [notes, exact, notes, other, third].map(row => ({ row, revision: row.revision, similarity: 0.9 }));
  assert.deepEqual(recallSelection(store, "where is the history announced", MEMORY_DEFAULTS).selected, []);
  const hybrid = recallSelection(store, "./gradlew check", MEMORY_DEFAULTS, undefined, hits);
  assert.deepEqual(hybrid.selected.map(row => row.id), [exact.id, notes.id, other.id]);
  assert.deepEqual([...hybrid.semanticRanks.keys()], [notes.id, other.id]);
  const lower = recallSelection(store, "./gradlew check", { ...MEMORY_DEFAULTS, maxSemanticRecallItems: 1 }, undefined, hits);
  assert.deepEqual(lower.selected.map(row => row.id), [exact.id, notes.id]);
  const higher = recallSelection(store, "./gradlew check", { ...MEMORY_DEFAULTS, maxSemanticRecallItems: 3 }, undefined, hits);
  assert.deepEqual(higher.selected.map(row => row.id), [exact.id, notes.id, other.id, third.id]);
  const one = recallSelection(store, "./gradlew check", { ...MEMORY_DEFAULTS, maxRecallItems: 1 }, undefined, hits);
  assert.deepEqual(one.selected.map(row => row.id), [exact.id]);
  assert.equal(recallSelection(store, "./gradlew check", MEMORY_DEFAULTS, undefined, []).text,
    recallSelection(store, "./gradlew check", MEMORY_DEFAULTS).text);
});


test("local helper indexes past nulls, recovers a paraphrase, enforces freshness and times out", async t => {
  const { dir, store } = fixture(t);
  const wanted = save(store, "release.notes", "Do not maintain CHANGELOG.md");
  for (let i = 0; i < 8; i++) save(store, `unsupported.${i}`, `Unsupported observation ${i}`);
  const path = join(dir, "embedding-helper");
  fakeHelper(path);
  const controller = new AbortController();
  const client = new SemanticRecall(relative(process.cwd(), path), controller.signal);
  t.after(() => controller.abort());
  await client.index(store, () => true);
  const result = await client.lookup(store, "release messaging", controller.signal, () => true);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.hits.map(hit => hit.row.id), [wanted.id]);
  const pending = client.lookup(store, "slow query", controller.signal, () => true);
  assert(store.forget(wanted.id, wanted.revision));
  assert.deepEqual((await pending).hits, []);
  const again = save(store, "release.notes", "Do not maintain CHANGELOG.md");
  await client.index(store, () => true);
  const fresh = await client.lookup(store, "release messaging", controller.signal, () => true);
  assert(store.forget(again.id, again.revision));
  assert.deepEqual(client.revalidate(store, fresh).hits, []);
  save(store, "release.notes", "Do not maintain CHANGELOG.md");
  await client.index(store, () => true);
  const long = await client.lookup(store, "🚀".repeat(550), controller.signal, () => true);
  assert.equal(long.status, "fallback");
  const started = performance.now();
  assert.equal((await client.lookup(store, "hang forever", controller.signal, () => true)).status, "fallback");
  assert(performance.now() - started < 1_000);
  await delay(20);
  await client.index(store, () => true);
  assert.equal((await client.lookup(store, "release messaging", controller.signal, () => false)).status, "fallback");
  assert.equal((await client.lookup(store, "release messaging", controller.signal, () => true)).status, "ready");
});


test("backfill interrupted by a lookup remains eligible for retry", async t => {
  const { dir, store } = fixture(t);
  save(store, "release.notes", "Do not maintain CHANGELOG.md");
  const path = join(dir, "embedding-helper");
  fakeHelper(path);
  const controller = new AbortController();
  const client = new SemanticRecall(path, controller.signal);
  t.after(() => controller.abort());
  await client.index(store, () => true);
  assert.equal(client.needsIndexRetry(), false);
  const pending = client.lookup(store, "slow query", controller.signal, () => true);
  const newRow = save(store, "release.links", "Link to CHANGELOG from the home page");
  await client.index(store, () => true);
  assert.equal((await pending).status, "ready");
  assert.equal(client.needsIndexRetry(), true);
  await client.index(store, () => true);
  assert.equal(client.needsIndexRetry(), false);
  const result = await client.lookup(store, "release messaging", controller.signal, () => true);
  assert(result.hits.some(hit => hit.row.id === newRow.id));
});
