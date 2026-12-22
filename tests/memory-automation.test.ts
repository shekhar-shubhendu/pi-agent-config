import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../extensions/lib/memory/store.ts";
import { validateCandidate } from "../extensions/lib/memory/records.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-memory-auto-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const open = () => new MemoryStore(join(root, "memory.db"), { id: "fixture", name: "Fixture", root });
  return open;
}
const candidate = (key: string, content: string) => validateCandidate({ key, content, category: "convention" });
const messages = [{ role: "user", text: "Use the Gradle wrapper" }];
const automatic = (key: string, content: string) => ({ candidate: candidate(key, content), source: { type: "automatic" as const, session: "session", message: "turn-1" } });

test("adjacent turns survive reopen, while leases and persisted IDs prevent duplicate processing", t => {
  const open = fixture(t);
  const first = open();
  assert.equal(first.enqueueTurn("session", "turn-0", messages), "paused");
  first.setAutomation(true);
  assert.equal(first.enqueueTurn("session", "turn-1", messages), "queued");
  assert.equal(first.enqueueTurn("session", "turn-2", messages), "queued");
  const lease = first.claimAutomation("turns", 1_000, 500)!;
  first.close();
  const next = open();
  t.after(() => next.close());
  assert.equal(next.claimAutomation("turns", 1_300, 500), undefined);
  const resumed = next.claimAutomation("turns", 1_600, 500)!;
  assert.deepEqual(resumed.turns.map(turn => turn.entry), ["turn-1", "turn-2"]);
  assert.equal(next.completeAutomation(lease, { observations: [], handoff: "stale" }, 20, 1_610), false);
  assert.equal(next.completeAutomation(resumed, { observations: [automatic("build.command", "Use ./gradlew test.")], handoff: "Tests not yet run." }, 20, 1_620), true);
  assert.equal(next.enqueueTurn("session", "turn-1", messages), "duplicate");
  assert.equal(next.automationStatus().pending, 0);
  assert.equal(next.automationStatus().handoff, "Tests not yet run.");
  assert.equal(next.search("gradlew").length, 1);
});

test("pause and retry do not lose a pending batch, and automatic updates respect corrections and pins", t => {
  const store = fixture(t)();
  t.after(() => store.close());
  store.setAutomation(true);
  store.enqueueTurn("session", "turn-1", messages);
  const first = store.claimAutomation("turns", 1_000, 500)!;
  store.failAutomation(first, 1_100);
  assert.equal(store.automationStatus().pending, 1);
  assert.equal(store.claimAutomation("turns", 1_101, 500), undefined);
  const retry = store.claimAutomation("turns", 20_000, 500)!;
  store.setAutomation(false);
  assert.equal(store.completeAutomation(retry, { observations: [], handoff: "stale" }, 20, 20_001), false);
  store.setAutomation(true);
  const resumed = store.claimAutomation("turns", 20_002, 500)!;
  const keys = ["active", "pinned", "corrected"];
  store.completeAutomation(resumed, { observations: keys.map(key => automatic(key, `Old ${key}.`)), handoff: "Initial" }, 20, 20_003);
  const pinned = store.search("pinned")[0].id;
  store.pin(pinned, true);
  const corrected = candidate("corrected", "User correction.");
  store.save(corrected, { type: "manual", session: "owner" }, 20, store.plan(corrected));
  store.enqueueTurn("session", "turn-2", messages);
  const batch = store.claimAutomation("turns", 21_000, 500)!;
  store.completeAutomation(batch, { observations: keys.map(key => automatic(key, `New ${key}.`)), handoff: "Updated" }, 20, 21_010);
  assert.deepEqual(store.list().map(row => row.content).sort(), ["New active.", "Old pinned.", "User correction."]);
});

test("automatic learner receives only screened evidence, skips unchanged bootstrap and validates turn citations", async t => {
  const { admitTurn, processAutomation } = await import("../extensions/lib/memory/automation.ts");
  const { MEMORY_DEFAULTS } = await import("../extensions/lib/memory/config.ts");
  const store = fixture(t)();
  t.after(() => store.close());
  store.setAutomation(true);
  const responses: string[] = [];
  const inputs: unknown[] = [];
  const ctx = {
    model: {}, sessionManager: { getSessionId: () => "test" },
    modelRegistry: { streamSimple(_model: unknown, context: { messages: { content: string }[] }) {
      inputs.push(JSON.parse(context.messages[0].content));
      return { result: async () => ({ stopReason: "stop", content: responses.shift() }) };
    } },
  } as unknown as Parameters<typeof processAutomation>[0];
  const access = {
    signal: new AbortController().signal,
    scan: async (text: string) => { if (text.includes("test-secret")) throw new Error("scanner blocked"); },
    enabled: () => ({ store, config: MEMORY_DEFAULTS }), admin: () => store,
  };
  const user = (text: string) => ({ id: "turn", type: "message", message: { role: "user", content: text } });
  await assert.rejects(admitTurn(access, "session", [user("test-secret")]), /scanner blocked/);
  assert.equal(store.automationStatus().pending, 0);
  await admitTurn(access, "session", [user("Test with the wrapper"), { id: "hidden", type: "message", message: { role: "assistant", content: "test-secret" } },
    { id: "edit", type: "context_edit", targetId: "hidden", replacement: null },
    { id: "raw", type: "message", message: { role: "toolResult", toolName: "read", content: "test-secret" } }]);
  const batch = store.claimAutomation("turns", Date.now(), 10_000)!;
  const entry = { key: "tests.wrapper", category: "command", content: "Use the Gradle wrapper.", evidence: String(batch.turns[0].id) };
  responses.push(JSON.stringify({ handoff: "Run the integration tests next.", observations: [entry] }));
  await processAutomation(ctx, access, batch, "");
  assert.equal(store.search("wrapper").length, 1);
  assert.equal(store.get(store.search("wrapper")[0].id)?.sourceMessage, "turn");
  assert.ok(!JSON.stringify(inputs).includes("test-secret"));

  const { mkdtempSync, realpathSync, writeFileSync } = await import("node:fs");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-auto-snapshot-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "README.md"), "Run the wrapper from the repo root.");
  responses.push(JSON.stringify([{ ...entry, key: "build.root", content: "Run from the root.", evidence: "README.md" }]));
  await processAutomation(ctx, access, store.claimAutomation("bootstrap", Date.now(), 10_000)!, root);
  assert.deepEqual(store.get(store.search("root")[0].id)?.relatedFiles, ["README.md"]);
  await processAutomation(ctx, access, store.claimAutomation("bootstrap", Date.now(), 10_000)!, root);
  assert.equal(inputs.length, 2);
});

test("observation capacity defaults to 1000 and allows larger values or no cap", async () => {
  const { parseMemorySettings } = await import("../extensions/lib/memory/config.ts");
  assert.equal(parseMemorySettings().maxMemoriesPerProject, 1_000);
  assert.equal(parseMemorySettings({ maxMemoriesPerProject: 50_000 }).maxMemoriesPerProject, 50_000);
  assert.equal(parseMemorySettings({ maxMemoriesPerProject: null }).maxMemoriesPerProject, null);
});

test("bootstrap scan and turn citation failures cannot publish automatic facts or handoffs", async t => {
  const { processAutomation } = await import("../extensions/lib/memory/automation.ts");
  const { MEMORY_DEFAULTS } = await import("../extensions/lib/memory/config.ts");
  const { realpathSync, writeFileSync } = await import("node:fs");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-auto-blocked-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = fixture(t)();
  t.after(() => store.close());
  store.setAutomation(true);
  let requests = 0;
  const ctx = { model: {}, sessionManager: { getSessionId: () => "test" }, modelRegistry: { streamSimple() {
    requests++;
    return { result: async () => ({ stopReason: "stop", content: JSON.stringify({ handoff: "Invalid batch.", observations: [
      { key: "invalid.fact", category: "command", content: "Do not save me.", evidence: "not-offered" },
    ] }) }) };
  } } } as unknown as Parameters<typeof processAutomation>[0];
  const access = { signal: new AbortController().signal, scan: async (text: string) => {
    if (text.includes("blocked evidence")) throw new Error("Scan blocked potential secret");
  }, enabled: () => ({ store, config: MEMORY_DEFAULTS }), admin: () => store };
  writeFileSync(join(root, "README.md"), "blocked evidence");
  const bootstrap = store.claimAutomation("bootstrap", Date.now(), 10_000)!;
  await assert.rejects(processAutomation(ctx, access, bootstrap, root), /Scan blocked/);
  store.failAutomation(bootstrap, Date.now());
  assert.equal(requests, 0);
  assert.equal(store.automationStatus().bootstrappedAt, null);
  store.enqueueTurn("session", "turn", messages);
  const batch = store.claimAutomation("turns", Date.now(), 10_000)!;
  await assert.rejects(processAutomation(ctx, access, batch, root), /invalid candidate JSON/);
  assert.equal(store.automationStatus().handoff, null);
  assert.equal(store.automationStatus().pending, 1);
  assert.equal(store.count(), 0);
});

test("forget through another connection prevents stale automation from recreating the note", t => {
  const open = fixture(t);
  const writer = open();
  const owner = open();
  t.after(() => { writer.close(); owner.close(); });
  writer.setAutomation(true);
  const old = automatic("build.fact", "Old stale build fact.");
  const note = writer.save(old.candidate, old.source, null, writer.plan(old.candidate)).memory;
  const now = Date.now();
  writer.enqueueTurn("session", "old-turn", messages, now - 1_000);
  const lease = writer.claimAutomation("turns", now, 10_000)!;
  assert.ok(owner.forget(note.id, note.revision));
  const replacement = { ...old, source: { ...old.source, evidenceAt: now - 1_000 } };
  assert.ok(writer.completeAutomation(lease, { observations: [replacement] }, null, now + 1));
  assert.equal(writer.count(), 0);
});

test("older queued evidence cannot overwrite a newer working-tree observation", t => {
  const store = fixture(t)();
  t.after(() => store.close());
  store.setAutomation(true);
  store.enqueueTurn("session", "old-turn", messages, 900);
  const bootstrap = store.claimAutomation("bootstrap", 1_000, 500)!;
  const withEvidence = (content: string, evidenceAt: number) => {
    const entry = automatic("build.fact", content);
    return { ...entry, source: { ...entry.source, evidenceAt } };
  };
  store.completeAutomation(bootstrap, { observations: [withEvidence("Use the current Gradle wrapper.", 1_000)] }, null, 1_010);
  const batch = store.claimAutomation("turns", 1_011, 500)!;
  store.completeAutomation(batch, { observations: [withEvidence("Use the older Maven wrapper.", 900)] }, null, 1_020);
  assert.deepEqual(store.list().map(row => row.content), ["Use the current Gradle wrapper."]);
});

test("an unfinished forced refresh survives closing and reopening", t => {
  const open = fixture(t);
  const first = open();
  first.setAutomation(true);
  first.requestRefresh();
  const failed = first.claimAutomation("bootstrap", 1_000, 500)!;
  assert.ok(failed.refresh);
  first.failAutomation(failed, 1_001);
  first.close();
  const next = open();
  t.after(() => next.close());
  const retry = next.claimAutomation("bootstrap", 10_000, 500)!;
  assert.equal(retry.refresh, failed.refresh);
  assert.ok(next.completeAutomation(retry, { observations: [], fingerprint: "fingerprint" }, null, 10_001));
  assert.equal(next.automationStatus().refresh, 0);
});

test("malformed recovered queue evidence is discarded without contacting a learner", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { processAutomation } = await import("../extensions/lib/memory/automation.ts");
  const { MEMORY_DEFAULTS } = await import("../extensions/lib/memory/config.ts");
  const root = mkdtempSync(join(tmpdir(), "pi-corrupt-capture-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, "memory.db");
  const store = new MemoryStore(path, { id: "test", name: "Fixture", root });
  t.after(() => store.close());
  store.setAutomation(true);
  store.enqueueTurn("session", "turn-a", messages);
  store.enqueueTurn("session", "turn-b", messages);
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE memory_turns SET body = ? WHERE entry = 'turn-a'").run("[broken json");
  raw.prepare("UPDATE memory_turns SET body = ? WHERE entry = 'turn-b'").run('[{"role":"toolResult","text":"raw evidence"}]');
  raw.close();
  const lease = store.claimAutomation("turns", Date.now(), 5_000)!;
  const access = { signal: AbortSignal.timeout(3_000), enabled: () => ({ store, config: MEMORY_DEFAULTS }), admin: () => store, scan: async () => {} };
  assert.ok(await processAutomation({} as Parameters<typeof processAutomation>[0], access, lease, root));
  assert.equal(store.automationStatus().pending, 0);
  assert.match(store.automationStatus().admissionWarning ?? "", /Malformed queued evidence/);
});

test("joined emoji survive capture and equivalent citations choose the newest evidence in either order", async t => {
  const { admitTurn, processAutomation } = await import("../extensions/lib/memory/automation.ts");
  const { MEMORY_DEFAULTS } = await import("../extensions/lib/memory/config.ts");
  for (const reverse of [false, true]) {
    const store = fixture(t)();
    t.after(() => store.close());
    store.setAutomation(true);
    const note = automatic("build.fact", "Use the Gradle wrapper.");
    const original = store.save(note.candidate, note.source, null, store.plan(note.candidate)).memory;
    const access = { signal: AbortSignal.timeout(3_000), enabled: () => ({ store, config: MEMORY_DEFAULTS }), admin: () => store, scan: async () => {} };
    const admit = (id: string, timestamp: number) => admitTurn(access, "session", [{ type: "message", id,
      message: { role: "user", timestamp, content: "Use the wrapper 👩‍💻" } }]);
    assert.equal(await admit("older", Date.now() - 3_000), "queued");
    assert.ok(store.forget(original.id, original.revision));
    assert.equal(await admit("newer", Date.now() + 1_000), "queued");
    const lease = store.claimAutomation("turns", Date.now(), 5_000)!;
    const citations = lease.turns.map(turn => ({ key: "build.fact", category: "convention", content: "Use the Gradle wrapper.", evidence: String(turn.id) }));
    if (reverse) citations.reverse();
    let input = "";
    const ctx = { model: {}, sessionManager: { getSessionId: () => "test" }, modelRegistry: { streamSimple(_model: unknown, context: { messages: { content: string }[] }) {
      input = context.messages[0].content;
      return { result: async () => ({ stopReason: "stop", content: JSON.stringify({ handoff: null, observations: citations }) }) };
    } } } as unknown as Parameters<typeof processAutomation>[0];
    assert.ok(await processAutomation(ctx, access, lease, ""));
    assert.match(input, /👩‍💻/u);
    assert.equal(store.list()[0]?.sourceMessage, "newer");
  }
});

test("equivalent learner proposals with different keys update the existing identity first", async t => {
  const { processAutomation } = await import("../extensions/lib/memory/automation.ts");
  const { MEMORY_DEFAULTS } = await import("../extensions/lib/memory/config.ts");
  for (const reverse of [false, true]) {
    const store = fixture(t)();
    t.after(() => store.close());
    store.setAutomation(true);
    const old = automatic("build.command", "Use Maven.");
    const note = store.save(old.candidate, { ...old.source, evidenceAt: 10 }, null, store.plan(old.candidate)).memory;
    store.enqueueTurn("session", "change", messages, 20);
    store.enqueueTurn("session", "corroborate", messages, 30);
    const lease = store.claimAutomation("turns", Date.now(), 5_000)!;
    const observations = lease.turns.map((turn, index) => ({
      key: index === 0 ? "build.command" : "build.tool",
      category: "convention", content: "Use Gradle.", evidence: String(turn.id),
    }));
    if (reverse) observations.reverse();
    const ctx = { model: {}, sessionManager: { getSessionId: () => "test" }, modelRegistry: { streamSimple() {
      return { result: async () => ({ stopReason: "stop", content: JSON.stringify({ handoff: null, observations }) }) };
    } } } as unknown as Parameters<typeof processAutomation>[0];
    const access = { signal: AbortSignal.timeout(3_000), enabled: () => ({ store, config: MEMORY_DEFAULTS }), admin: () => store, scan: async () => {} };
    assert.ok(await processAutomation(ctx, access, lease, ""));
    assert.deepEqual(store.list().map(row => [row.id, row.key, row.content]), [[note.id, "build.command", "Use Gradle."]]);
  }
});
