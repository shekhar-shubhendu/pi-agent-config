import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HIDE_TOOLS,
  decorateEditsForLog,
  digestEntries,
  entryText,
  formatContextMeter,
  formatCost,
  formatEditBatches,
  formatTokenCount,
  headTailDigest,
  listEntries,
  parseFreeHandSettings,
  planUndo,
  readEditBatches,
  serializeFreeHandSettings,
  validateContextEdits,
  type SessionEntryLike,
} from '../extensions/lib/freehand.ts';

const entries: SessionEntryLike[] = [
  { id: 'a1', type: 'message', message: { role: 'user', content: 'please refactor the parser' } },
  { id: 'a2', type: 'message', message: { role: 'assistant', content: 'x'.repeat(4000) } },
  { id: 'a3', type: 'message', message: { role: 'toolResult', content: 'y'.repeat(200) } },
  { id: 'a4', type: 'custom', customType: 'note', data: { ok: true } },
];

test('parseFreeHandSettings accepts the boolean shorthand and an object with hideTools', () => {
  assert.deepEqual(parseFreeHandSettings(true), { enabled: true, hideTools: DEFAULT_HIDE_TOOLS });
  assert.deepEqual(parseFreeHandSettings(undefined), { enabled: true, hideTools: DEFAULT_HIDE_TOOLS });
  assert.deepEqual(parseFreeHandSettings({ enabled: false, hideTools: ['read', ' grep ', ''] }), {
    enabled: false,
    hideTools: ['read', 'grep'],
  });
  // Invalid shapes fall back to the defaults instead of throwing.
  assert.deepEqual(parseFreeHandSettings({ enabled: 'yes', hideTools: 'read' }), {
    enabled: true,
    hideTools: DEFAULT_HIDE_TOOLS,
  });
});

test('serializeFreeHandSettings keeps the bare boolean unless hideTools is customised', () => {
  assert.equal(serializeFreeHandSettings({ enabled: false, hideTools: DEFAULT_HIDE_TOOLS }), false);
  assert.deepEqual(serializeFreeHandSettings({ enabled: true, hideTools: ['read'] }), {
    enabled: true,
    hideTools: ['read'],
  });
});

test('entries are flattened to text with a token estimate', () => {
  assert.equal(entryText(entries[0]), 'please refactor the parser');
  assert.equal(entryText({ id: 'x', kind: 'custom', customType: 'c', data: { a: 1 } } as SessionEntryLike), '{"a":1}');
  assert.equal(entryText({ id: 'y', type: 'compaction', summary: 'short summary' } as SessionEntryLike), 'short summary');
});

test('listEntries reports per-entry sizes, sorts by size and filters', () => {
  const all = listEntries(entries);
  assert.match(all, /^# 4 of 4 entries · ~1060 tokens \(estimated\)/);
  assert.match(all, /^a2\tassistant\t1000tok\tx{5}/m);

  // Largest first is what the model needs to decide what to prune.
  const bySize = listEntries(entries, { sort: 'size' });
  assert.deepEqual(
    bySize.split('\n').slice(1).map((line) => line.split('\t')[0]),
    ['a2', 'a3', 'a1', 'a4'],
  );

  assert.equal(listEntries(entries, { role: 'user' }).split('\n').length, 2);
  assert.equal(listEntries(entries, { type: 'toolResult' }).split('\n').length, 2);
  assert.equal(listEntries(entries, { type: 'tool_result' }).split('\n').length, 2);
  assert.equal(listEntries(entries, { minTokens: 100 }).split('\n').length, 2);
  assert.match(listEntries(entries, { limit: 1 }), /^# 1 of 4 entries/);
});

test('formatTokenCount keeps counts short', () => {
  assert.equal(formatTokenCount(950), '950');
  assert.equal(formatTokenCount(30_400), '30.4k');
  assert.equal(formatTokenCount(200_000), '200k');
  assert.equal(formatTokenCount(1_500_000), '1.50M');
  assert.equal(formatTokenCount(Number.NaN), '?');
});

test('the meter shows a percentage of the window and the run total', () => {
  const meter = formatContextMeter({
    turnIndex: 3,
    tokens: 30_400,
    contextWindow: 200_000,
    inputTokens: 12_300,
    outputTokens: 412,
    turnCost: 0.01,
    runCost: 0.42,
    elapsedMs: 72_000,
  });
  assert.equal(
    meter,
    '[harness] turn 3 | context 30.4k / 200k (15%) | in 12.3k out 412 | $0.01 turn · $0.42 run | 1.2 min elapsed',
  );

  // Unknown token counts stay honest instead of printing a fake number.
  assert.match(formatContextMeter({ turnIndex: 1, tokens: null, elapsedMs: 0 }), /context \? tokens/);

  // No window known: plain token count, no percentage.
  assert.match(formatContextMeter({ turnIndex: 1, tokens: 1200, elapsedMs: 0 }), /context 1\.2k tokens/);
});

test('the meter asks for a prune once the context is mostly full', () => {
  const meter = formatContextMeter({ turnIndex: 9, tokens: 160_000, contextWindow: 200_000, elapsedMs: 1000 });
  assert.match(meter, /context 160k \/ 200k \(80%\)/);
  assert.match(meter, /context is 80% full; prune with the context tool/);

  const below = formatContextMeter({ turnIndex: 9, tokens: 60_000, contextWindow: 200_000, elapsedMs: 1000 });
  assert.doesNotMatch(below, /prune with the context tool/);
});

test('headTailDigest keeps the ends and reports what it dropped', () => {
  const long = `START ${'m'.repeat(5000)} END`;
  const digest = headTailDigest(long, 100, 50);
  assert.ok(digest.startsWith('START '));
  assert.ok(digest.endsWith('END'));
  assert.match(digest, /… \[elided \d+ chars\] …/);
  assert.ok(digest.length < long.length);

  assert.equal(headTailDigest('short', 100, 50), 'short');
});

test('digestEntries labels each entry before compressing', () => {
  const digest = digestEntries(entries, { headChars: 20, tailChars: 10 });
  assert.match(digest, /\[user a1\] please ref/);
  assert.match(digest, /elided/);
});

test('edit batches can be read back and marked undone', () => {
  const log: SessionEntryLike[] = [
    { id: 'l1', type: 'custom', customType: 'context_edit_log', data: { edits: [{ targetId: 'a1', replacement: null }, { targetId: 'a2', replacement: 'small' }] } },
    { id: 'l2', type: 'custom', customType: 'context_edit_log', data: { edits: [{ targetId: 'a3', replacement: null }] } },
    { id: 'l3', type: 'custom', customType: 'context_edit_log', data: { undoOf: 1 } },
  ];
  const batches = readEditBatches(log);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0].edits, [
    { targetId: 'a1', replacement: null },
    { targetId: 'a2', replacement: 'small' },
  ]);
  assert.equal(batches[0].undone, false);
  assert.equal(batches[1].undone, true);

  const text = formatEditBatches(batches);
  assert.match(text, /#1 2 entries: 1 removed, 1 replaced/);
  assert.match(text, /#2 \(undone\) 1 entries: 1 removed, 0 replaced/);
  assert.equal(formatEditBatches([]), 'No context edits yet.');
});

test('sub-cent spend is labelled instead of rounding to $0.00', () => {
  assert.equal(formatCost(0), '$0.00');
  assert.equal(formatCost(0.004), '<$0.01');
  assert.equal(formatCost(0.12), '$0.12');
  assert.match(
    formatContextMeter({ turnIndex: 1, tokens: 10, contextWindow: 100, turnCost: 0.004, runCost: 0.004, elapsedMs: 0 }),
    /<\$0\.01 turn · <\$0\.01 run/,
  );
});

test('the edit log captures original text and skips undo restores', () => {
  const logged = decorateEditsForLog(
    [
      { targetId: 'a1', replacement: null },
      { targetId: 'a2', replacement: 'shrunk' },
      { targetId: 'a1', replacement: 'restored', undoOf: 0 },
    ],
    entries,
  );
  assert.deepEqual(logged, [
    { targetId: 'a1', replacement: null, original: 'please refactor the parser' },
    { targetId: 'a2', replacement: 'shrunk', original: 'x'.repeat(4000) },
  ]);
});

test('planUndo restores the newest live batch from the logged originals', () => {
  const batches = readEditBatches([
    { id: 'l1', type: 'custom', customType: 'context_edit_log', data: { edits: [{ targetId: 'gone', replacement: null, original: 'recovered text' }] } },
  ]);

  // The entry itself is no longer in the session; the logged original still restores it.
  const plan = planUndo(batches, []);
  assert.equal(plan.kind, 'restore');
  assert.deepEqual(plan, {
    kind: 'restore',
    batch: 0,
    edits: [{ targetId: 'gone', replacement: 'recovered text', undoOf: 0 }],
    skipped: 0,
  });
});

test('planUndo refuses to mark a batch undone when nothing can be restored', () => {
  const batches = readEditBatches([
    { id: 'l1', type: 'custom', customType: 'context_edit_log', data: { edits: [{ targetId: 'gone', replacement: null }] } },
  ]);
  assert.deepEqual(planUndo(batches, []), { kind: 'empty', batch: 0 });
  assert.deepEqual(planUndo([], []), { kind: 'none' });
});


const toolEntries: SessionEntryLike[] = [
  { id: 'u1', type: 'message', message: { role: 'user', content: 'run checks' } },
  { id: 'c1', type: 'message', message: { role: 'assistant', content: [
    { type: 'text', text: 'running checks' },
    { type: 'toolCall', id: 'call_a', name: 'bash', arguments: {} },
  ] } },
  { id: 'r1', type: 'message', message: { role: 'toolResult', toolCallId: 'call_a', content: [{ type: 'text', text: 'x'.repeat(2000) }] } },
  { id: 'c2', type: 'message', message: { role: 'assistant', content: [
    { type: 'toolCall', id: 'call_b', name: 'bash', arguments: {} },
    { type: 'toolCall', id: 'call_c', name: 'bash', arguments: {} },
  ] } },
  { id: 'r2', type: 'message', message: { role: 'toolResult', toolCallId: 'call_b', content: 'first result' } },
  { id: 'r3', type: 'message', message: { role: 'toolResult', toolCallId: 'call_c', content: 'second result' } },
  { id: 'c3', type: 'message', message: { role: 'assistant', content: [
    { type: 'toolCall', id: 'call_pending', name: 'bash', arguments: {} },
  ] } },
  { id: 'a1', type: 'message', message: { role: 'assistant', content: 'plain answer' } },
];
test('context edits allow shortening results and removing complete exchanges', () => {
  assert.deepEqual(validateContextEdits(toolEntries, [{ targetId: 'r1', replacement: '[omitted]' }]), { ok: true });
  assert.deepEqual(validateContextEdits(toolEntries, [
    { targetId: 'c2', replacement: null },
    { targetId: 'r2', replacement: null },
    { targetId: 'r3', replacement: null },
  ]), { ok: true });
});
test('context edits reject partial exchanges, replaced calls and unfinished calls', () => {
  const rejected = [
    { edits: [{ targetId: 'c1', replacement: null }], mentions: ['c1', 'r1'] },
    { edits: [{ targetId: 'r1', replacement: null }], mentions: ['c1', 'r1'] },
    { edits: [{ targetId: 'c2', replacement: null }, { targetId: 'r2', replacement: null }], mentions: ['c2', 'r3'] },
    { edits: [
      { targetId: 'c2', replacement: null },
      { targetId: 'r2', replacement: null },
      { targetId: 'r3', replacement: 'kept result' },
    ], mentions: ['c2', 'r3'] },
    { edits: [{ targetId: 'c1', replacement: 'replaced call' }], mentions: ['c1'] },
    { edits: [{ targetId: 'c3', replacement: null }], mentions: ['c3', 'call_pending'] },
  ];
  for (const { edits, mentions } of rejected) {
    const check = validateContextEdits(toolEntries, edits);
    assert.equal(check.ok, false, JSON.stringify(edits));
    assert.match(check.ok ? '' : check.error, /tool/i);
    for (const mention of mentions) assert.ok((check.ok ? '' : check.error).includes(mention));
  }
});
test('context edit validation uses the last replacement for each target', () => {
  const valid = validateContextEdits(toolEntries, [
    { targetId: 'r1', replacement: '[old]' },
    { targetId: 'c1', replacement: null },
    { targetId: 'r1', replacement: null },
  ]);
  assert.deepEqual(valid, { ok: true });
  const invalid = validateContextEdits(toolEntries, [
    { targetId: 'c1', replacement: null },
    { targetId: 'r1', replacement: null },
    { targetId: 'r1', replacement: '[kept]' },
  ]);
  assert.equal(invalid.ok, false);
  assert.match(invalid.ok ? '' : invalid.error, /r1/);
});


test('undo restores structured tool exchanges without breaking their calls and results', () => {
  const removed = [
    { targetId: 'c1', replacement: null },
    { targetId: 'r1', replacement: null },
  ];
  const persisted = JSON.parse(JSON.stringify(decorateEditsForLog(removed, toolEntries)));
  const batches = readEditBatches([
    { id: 'log', type: 'custom', customType: 'context_edit_log', data: { edits: persisted } },
  ]);
  const plan = planUndo(batches, toolEntries);
  assert.equal(plan.kind, 'restore');
  if (plan.kind !== 'restore') return;
  assert.deepEqual(plan.edits.map(edit => edit.replacement), [
    toolEntries[1].message?.content,
    toolEntries[2].message?.content,
  ]);
  assert.deepEqual(validateContextEdits(toolEntries, plan.edits), { ok: true });
});


test('context edit validation respects exchanges already removed by earlier turns', () => {
  const afterRemoval = [
    ...toolEntries,
    { id: 'e1', type: 'context_edit' as const, targetId: 'c1', replacement: null },
    { id: 'e2', type: 'context_edit' as const, targetId: 'r1', replacement: null },
  ];
  const resurrect = validateContextEdits(afterRemoval, [{ targetId: 'r1', replacement: '[summary]' }]);
  assert.equal(resurrect.ok, false);
  assert.match(resurrect.ok ? '' : resurrect.error, /r1/);
  assert.deepEqual(validateContextEdits(afterRemoval, [{ targetId: 'a1', replacement: '[summary]' }]), { ok: true });
  assert.deepEqual(validateContextEdits(afterRemoval, [
    { targetId: 'c1', replacement: toolEntries[1].message!.content },
    { targetId: 'r1', replacement: toolEntries[2].message!.content },
  ]), { ok: true });
});


test('undo restores entries whose original tool result was empty', () => {
  const emptyResult = toolEntries.map(entry => entry.id === 'r1'
    ? { ...entry, message: { ...entry.message, content: '' } }
    : entry);
  const batches = readEditBatches([
    { id: 'log', type: 'custom', customType: 'context_edit_log', data: {
      edits: decorateEditsForLog([
        { targetId: 'c1', replacement: null },
        { targetId: 'r1', replacement: null },
      ], emptyResult),
    } },
  ]);
  const plan = planUndo(batches, emptyResult);
  assert.equal(plan.kind, 'restore');
  if (plan.kind !== 'restore') return;
  assert.equal(plan.edits.length, 2);
  assert.equal(plan.skipped, 0);
  assert.deepEqual(validateContextEdits(emptyResult, plan.edits), { ok: true });
});
