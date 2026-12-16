import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADVISOR_PRIOR_TOOL_LIMIT,
  ADVISOR_SYSTEM_PROMPT,
  AdvisorSessionState,
  DEFAULT_ADVISOR_CONFIG,
  buildAdvisorCompletions,
  buildAdvisorUsageRecord,
  buildAdvisorPrompt,
  buildTurnDigest,
  formatAdvisorNote,
  loadAdvisorConfigFromFile,
  meetsMinSeverity,
  parseAdvisorConfig,
  parseAdvisorResponse,
  saveAdvisorConfigToFile,
  shouldForceTurn,
  summarizeToolInput,
  summarizeToolResult,
} from '../extensions/lib/advisor.ts';
import { formatAdvisorStatusPill } from '../extensions/lib/status-ui.ts';

test('parseAdvisorConfig falls back to defaults for missing or invalid data', () => {
  assert.deepEqual(parseAdvisorConfig(undefined), DEFAULT_ADVISOR_CONFIG);
  assert.deepEqual(parseAdvisorConfig('nonsense'), DEFAULT_ADVISOR_CONFIG);
  assert.deepEqual(parseAdvisorConfig([]), DEFAULT_ADVISOR_CONFIG);
});

test('parseAdvisorConfig accepts boolean shorthand', () => {
  assert.equal(parseAdvisorConfig(true).enabled, true);
  assert.equal(parseAdvisorConfig(false).enabled, false);
  assert.equal(parseAdvisorConfig(true).minSeverity, DEFAULT_ADVISOR_CONFIG.minSeverity);
});

test('parseAdvisorConfig keeps valid fields and drops invalid ones', () => {
  const config = parseAdvisorConfig({
    enabled: true,
    model: '  anthropic/claude-opus-4-6  ',
    minSeverity: 'concern',
    maxNotesPerRun: 99,
    timeoutMs: 10,
    maxTokens: 12,
  });
  assert.equal(config.enabled, true);
  assert.equal(config.model, 'anthropic/claude-opus-4-6');
  assert.equal(config.minSeverity, 'concern');
  assert.equal(config.maxNotesPerRun, 10);
  assert.equal(config.timeoutMs, 1000);
  assert.equal(config.maxTokens, 64);

  const bad = parseAdvisorConfig({ minSeverity: 'shout', model: '   ', maxNotesPerRun: 'x' });
  assert.equal(bad.minSeverity, 'aside');
  assert.equal(bad.model, undefined);
  assert.equal(bad.maxNotesPerRun, DEFAULT_ADVISOR_CONFIG.maxNotesPerRun);
});

test('meetsMinSeverity drops none and respects the configured floor', () => {
  assert.equal(meetsMinSeverity('none', 'aside'), false);
  assert.equal(meetsMinSeverity('aside', 'aside'), true);
  assert.equal(meetsMinSeverity('aside', 'concern'), false);
  assert.equal(meetsMinSeverity('concern', 'concern'), true);
  assert.equal(meetsMinSeverity('blocker', 'blocker'), true);
});

test('summarizeToolInput picks the salient argument per tool', () => {
  assert.equal(summarizeToolInput('bash', { command: 'npm test' }), 'npm test');
  assert.equal(summarizeToolInput('edit', { path: 'src/app.ts', oldText: 'a', newText: 'b' }), 'src/app.ts');
  assert.equal(summarizeToolInput('grep', { pattern: 'TODO', path: 'src' }), '/TODO/ in src');
  assert.equal(summarizeToolInput('find', { pattern: '**/*.ts' }), '**/*.ts');
  assert.equal(summarizeToolInput('unknown_tool', { foo: 'bar' }), '{"foo":"bar"}');
  assert.equal(summarizeToolInput('review', { target: 'uncommitted' }), 'uncommitted');
  assert.equal(summarizeToolInput('review', { target: 'staged', focus: 'security' }), 'staged (focus: security)');
  assert.equal(summarizeToolInput('review', { steer: 'focus on errors' }), 'steer: focus on errors');
  assert.match(summarizeToolInput('review', { steer: 'focus on errors' }, 10), /^steer: foc… \[truncated \d+ chars\]$/);
  assert.match(summarizeToolInput('review', { target: 'staged', focus: 'security' }, 12), /^staged \(focu… \[truncated \d+ chars\]$/);
});

test('summarizeToolInput truncates long input', () => {
  const summary = summarizeToolInput('bash', { command: 'x'.repeat(400) }, 20);
  assert.ok(summary.length < 60);
  assert.match(summary, /truncated/);
});

test('summarizeToolResult handles empty and long output', () => {
  assert.equal(summarizeToolResult('   '), '(empty)');
  const summary = summarizeToolResult('y'.repeat(2000), 100);
  assert.match(summary, /truncated 1900 chars/);
});

test('buildTurnDigest includes the request, tools with status, and the assistant text', () => {
  const digest = buildTurnDigest({
    userRequest: 'Fix the retry bug',
    cwd: '/repo',
    assistantText: 'I updated the config loader.',
    toolUses: [
      { name: 'edit', summary: 'src/config.ts', isError: false, result: 'ok' },
      { name: 'bash', summary: 'npm test', isError: true, result: '1 failing' },
    ],
  });
  assert.match(digest, /Request: Fix the retry bug/);
  assert.match(digest, /1\. edit src\/config\.ts \[ok\]/);
  assert.match(digest, /2\. bash npm test \[ERROR\]/);
  assert.match(digest, /1 failing/);
  assert.match(digest, /Assistant said:\nI updated the config loader\./);
});

test('buildTurnDigest marks a turn with no tools', () => {
  const digest = buildTurnDigest({ cwd: '/repo', assistantText: '', toolUses: [] });
  assert.match(digest, /Tools this turn: \(none\)/);
  assert.match(digest, /Request: \(unknown\)/);
  assert.match(digest, /Assistant said:\n\(nothing\)/);
});

test('buildAdvisorPrompt carries earlier notes and the JSON contract', () => {
  const { systemPrompt, prompt } = buildAdvisorPrompt({
    digest: 'digest body',
    previousNotes: ['concern: the retry field is dropped'],
  });
  assert.match(systemPrompt, /pair programmer/);
  assert.match(systemPrompt, /"severity":"none\|aside\|concern\|blocker"/);
  assert.match(prompt, /Notes you already gave/);
  assert.match(prompt, /concern: the retry field is dropped/);
  assert.match(prompt, /digest body/);
  assert.match(prompt, /JSON object only/);
});

test('parseAdvisorResponse reads bare and fenced JSON', () => {
  assert.deepEqual(parseAdvisorResponse('{"severity":"concern","note":"retry dropped"}'), {
    severity: 'concern',
    note: 'retry dropped',
  });
  assert.deepEqual(
    parseAdvisorResponse('```json\n{"severity":"blocker","note":"rm -rf on the wrong path"}\n```'),
    { severity: 'blocker', note: 'rm -rf on the wrong path' },
  );
  assert.deepEqual(parseAdvisorResponse('Sure: {"severity":"aside","note":"naming"}'), {
    severity: 'aside',
    note: 'naming',
  });
});

test('parseAdvisorResponse normalizes none and empty notes', () => {
  assert.deepEqual(parseAdvisorResponse('{"severity":"none","note":""}'), { severity: 'none', note: '' });
  assert.deepEqual(parseAdvisorResponse('{"severity":"concern","note":"  "}'), { severity: 'none', note: '' });
  assert.deepEqual(parseAdvisorResponse('NONE'), { severity: 'none', note: '' });
  assert.deepEqual(parseAdvisorResponse('   '), undefined);
});

test('parseAdvisorResponse degrades an unparseable answer to a short aside', () => {
  const parsed = parseAdvisorResponse('This looks fine to me, though the test is weak.');
  assert.equal(parsed?.severity, 'aside');
  assert.match(parsed?.note ?? '', /test is weak/);

  const long = parseAdvisorResponse('z'.repeat(900));
  assert.equal(long?.severity, 'aside');
  // 400 chars of note plus the truncation marker.
  assert.ok((long?.note.length ?? 0) < 450, `note was ${long?.note.length} chars`);
});

test('parseAdvisorResponse ignores an unknown severity and keeps the text as an aside', () => {
  const parsed = parseAdvisorResponse('{"severity":"catastrophe","note":"boom"}');
  assert.equal(parsed?.severity, 'aside');
  assert.match(parsed?.note ?? '', /catastrophe/);
});

test('formatAdvisorNote prefixes severity and only asks for a response when it matters', () => {
  assert.equal(formatAdvisorNote({ severity: 'aside', note: 'minor' }), '[advisor] minor');
  assert.match(formatAdvisorNote({ severity: 'concern', note: 'x' }), /^\[advisor · concern\] x\n\nAddress it/);
  assert.match(formatAdvisorNote({ severity: 'blocker', note: 'x' }), /^\[advisor · blocker\] x\n\nStop and resolve/);
  assert.equal(formatAdvisorNote({ severity: 'none', note: '' }), '');
});

test('AdvisorSessionState reviews tool work and long answers', () => {
  const state = new AdvisorSessionState();
  state.startRun();
  assert.equal(state.shouldReview({ turnIndex: state.nextTurn(), hadToolCalls: true, assistantTextLength: 0 }), true);
  assert.equal(state.shouldReview({ turnIndex: state.nextTurn(), hadToolCalls: false, assistantTextLength: 40 }), false);
  assert.equal(state.shouldReview({ turnIndex: state.nextTurn(), hadToolCalls: false, assistantTextLength: 200 }), true);
});

test('AdvisorSessionState does not review the turn that answers its own note', () => {
  const state = new AdvisorSessionState();
  state.startRun();
  const first = state.nextTurn();
  assert.equal(state.shouldReview({ turnIndex: first, hadToolCalls: true, assistantTextLength: 0 }), true);
  state.recordNote(first);

  // The doer just replied to the note without doing new work: stay quiet.
  const second = state.nextTurn();
  assert.equal(state.shouldReview({ turnIndex: second, hadToolCalls: false, assistantTextLength: 500 }), false);

  // A turn with real work is reviewed again.
  const third = state.nextTurn();
  assert.equal(state.shouldReview({ turnIndex: third, hadToolCalls: true, assistantTextLength: 0 }), true);
});

test('AdvisorSessionState caps forced continuations per run and resets on a new prompt', () => {
  const state = new AdvisorSessionState();
  state.startRun();
  for (let i = 0; i < 3; i++) {
    const turn = state.nextTurn();
    assert.equal(state.canForceTurn(3), true);
    state.recordNote(turn);
  }
  assert.equal(state.canForceTurn(3), false);
  assert.equal(state.notesInRun, 3);

  state.startRun();
  assert.equal(state.canForceTurn(3), true);
  assert.equal(state.notesInRun, 0);
});

test('advisor status pill shows off and the active model', () => {
  assert.match(formatAdvisorStatusPill(undefined, false, 'session'), /Advisor\s+off/);
  assert.match(formatAdvisorStatusPill(undefined, true, 'claude-opus-4-6'), /Advisor\s+claude-opus-4-6/);
});

test('saveAdvisorConfigToFile round-trips and preserves unrelated settings', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-advisor-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  const file = join(dir, 'settings.json');
  await writeFile(file, JSON.stringify({ defaultModel: 'keep-me', reviewer: { model: 'x/y' } }, null, 2));

  const config = { ...DEFAULT_ADVISOR_CONFIG, enabled: true, model: 'anthropic/claude-opus-4-6', minSeverity: 'concern' as const };
  assert.deepEqual(saveAdvisorConfigToFile(file, config), { ok: true });

  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.defaultModel, 'keep-me');
  assert.deepEqual(saved.reviewer, { model: 'x/y' });
  assert.equal(saved.advisor.enabled, true);
  assert.equal(saved.advisor.model, 'anthropic/claude-opus-4-6');
  assert.equal(saved.advisor.minSeverity, 'concern');

  assert.deepEqual(loadAdvisorConfigFromFile(file), config);
});

test('saveAdvisorConfigToFile creates a missing settings file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-advisor-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  const file = join(dir, 'settings.json');
  assert.deepEqual(saveAdvisorConfigToFile(file, { ...DEFAULT_ADVISOR_CONFIG, enabled: true }), { ok: true });
  assert.equal(loadAdvisorConfigFromFile(file).enabled, true);
});

test('saveAdvisorConfigToFile refuses to overwrite malformed settings', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-advisor-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  const file = join(dir, 'settings.json');
  const broken = '{ "defaultModel": "x", ';
  await writeFile(file, broken);

  const result = saveAdvisorConfigToFile(file, { ...DEFAULT_ADVISOR_CONFIG, enabled: true });
  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.error : '', /not valid JSON/);
  assert.equal(await readFile(file, 'utf8'), broken);
});

test('loadAdvisorConfigFromFile falls back to defaults for missing or malformed files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-advisor-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  assert.deepEqual(loadAdvisorConfigFromFile(join(dir, 'missing.json')), DEFAULT_ADVISOR_CONFIG);

  const file = join(dir, 'settings.json');
  await writeFile(file, 'not json');
  assert.deepEqual(loadAdvisorConfigFromFile(file), DEFAULT_ADVISOR_CONFIG);
});

test('shouldForceTurn only spends a turn on notes that ask for an answer', () => {
  assert.equal(shouldForceTurn('aside', true), false);
  assert.equal(shouldForceTurn('concern', true), true);
  assert.equal(shouldForceTurn('blocker', true), true);
  assert.equal(shouldForceTurn('concern', false), false);
});

test('buildAdvisorCompletions completes subcommands on the first token', () => {
  const all = buildAdvisorCompletions('');
  assert.ok(all);
  assert.deepEqual(all.map((i) => i.value), ['on', 'off', 'model ', 'thinking ', 'min ', 'status', 'help']);

  const m = buildAdvisorCompletions('m');
  assert.deepEqual(m?.map((i) => i.label), ['model', 'min']);

  assert.equal(buildAdvisorCompletions('zzz'), null);
});

test('buildAdvisorCompletions continues into arguments once a subcommand is complete', () => {
  assert.deepEqual(buildAdvisorCompletions('min')?.map((i) => i.value), ['min aside', 'min concern', 'min blocker']);
  assert.deepEqual(buildAdvisorCompletions('min  ')?.map((i) => i.value), ['min aside', 'min concern', 'min blocker']);
  assert.deepEqual(buildAdvisorCompletions('mi')?.map((i) => i.label), ['min']);
  assert.deepEqual(
    buildAdvisorCompletions('model', [{ provider: 'openai', id: 'gpt-5' }])?.map((i) => i.value),
    ['model clear', 'model openai/gpt-5'],
  );
});

test('buildAdvisorCompletions offers clear and model specs after "model"', () => {
  const models = [
    { provider: 'anthropic', id: 'claude-opus-4-6' },
    { provider: 'openai', id: 'gpt-5' },
  ];

  const all = buildAdvisorCompletions('model ', models);
  assert.ok(all);
  assert.equal(all[0].value, 'model clear');
  assert.deepEqual(all.slice(1).map((i) => i.value), ['model anthropic/claude-opus-4-6', 'model openai/gpt-5']);

  // Bare model ids match too, so "cl" offers clear and every claude model.
  assert.deepEqual(buildAdvisorCompletions('model cl', models)?.map((i) => i.value), [
    'model clear',
    'model anthropic/claude-opus-4-6',
  ]);
  assert.deepEqual(
    buildAdvisorCompletions('model anth', models)?.map((i) => i.value),
    ['model anthropic/claude-opus-4-6'],
  );
  assert.deepEqual(
    buildAdvisorCompletions('model gpt', models)?.map((i) => i.value),
    ['model openai/gpt-5'],
  );
  assert.equal(buildAdvisorCompletions('model nope', models), null);
});

test('buildAdvisorCompletions offers severities after "min"', () => {
  assert.deepEqual(buildAdvisorCompletions('min ')?.map((i) => i.value), ['min aside', 'min concern', 'min blocker']);
  assert.deepEqual(buildAdvisorCompletions('min b')?.map((i) => i.value), ['min blocker']);
  assert.equal(buildAdvisorCompletions('on x'), null);
});

test('buildTurnDigest lists earlier tool calls of the run, and a text-only turn still shows them', () => {
  const digest = buildTurnDigest({
    userRequest: 'fix it',
    cwd: '/repo',
    toolUses: [],
    priorToolUses: [{ name: 'bash', summary: 'npm test', isError: false, result: '89 pass' }],
    assistantText: 'done',
  });
  assert.match(digest, /Tools this turn: \(none\)/);
  assert.match(digest, /Earlier tool calls this run \(last 1, oldest first\):\n- bash npm test \[ok\]/);
});

test('AdvisorSessionState keeps the newest run tool calls capped and resets on a new run', () => {
  const state = new AdvisorSessionState(DEFAULT_ADVISOR_CONFIG);
  state.startRun();
  for (let i = 0; i < ADVISOR_PRIOR_TOOL_LIMIT + 5; i++) {
    state.recordToolUses([{ name: 'read', summary: `f${i}`, isError: false, result: '' }]);
  }
  const kept = state.priorToolUses();
  assert.equal(kept.length, ADVISOR_PRIOR_TOOL_LIMIT);
  assert.equal(kept[0].summary, 'f5');
  assert.equal(kept[kept.length - 1].summary, `f${ADVISOR_PRIOR_TOOL_LIMIT + 4}`);
  state.startRun();
  assert.equal(state.priorToolUses().length, 0);
});

test('buildAdvisorUsageRecord reports out-of-band advisor spend with the model that answered', () => {
  const usage = { input: 900, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 1020, cost: { total: 0.004 } };

  // The response names the model that actually ran (e.g. a routed model wins over the request).
  assert.deepEqual(
    buildAdvisorUsageRecord(
      { provider: "litellm", model: "routed-model", usage },
      { provider: "anthropic", id: "claude-opus-4-6" },
      "turn 3",
    ),
    { kind: "advisor", provider: "litellm", model: "routed-model", usage, note: "turn 3" },
  );

  // Falling back to the resolved model keeps the record usable on minimal responses.
  assert.deepEqual(
    buildAdvisorUsageRecord({ usage }, { provider: "anthropic", id: "claude-opus-4-6" }),
    { kind: "advisor", provider: "anthropic", model: "claude-opus-4-6", usage },
  );

  // No usage means nothing to add: a failed call must not invent spend.
  assert.equal(buildAdvisorUsageRecord({ provider: "litellm" }, { provider: "litellm", id: "x" }), undefined);
});

test('ADVISOR_SYSTEM_PROMPT instructs against complaining about background review', () => {
  assert.match(ADVISOR_SYSTEM_PROMPT, /review.*subagent/i);
  assert.match(ADVISOR_SYSTEM_PROMPT, /background/i);
});

test('AdvisorSessionState skips turns that only trigger or steer background review', () => {
  const state = new AdvisorSessionState();
  state.startRun();
  const turn1 = state.nextTurn();
  // Single background review call should be skipped even with long assistant text
  assert.equal(
    state.shouldReview({
      turnIndex: turn1,
      hadToolCalls: true,
      assistantTextLength: 200,
      toolUses: [{ name: 'review', summary: 'uncommitted', isError: false, result: 'Review started in the background.' }],
    }),
    false,
  );

  // Turn with mixed tools (e.g. edit + review) should be reviewed
  const turn2 = state.nextTurn();
  assert.equal(
    state.shouldReview({
      turnIndex: turn2,
      hadToolCalls: true,
      assistantTextLength: 200,
      toolUses: [
        { name: 'edit', summary: 'src/index.ts', isError: false, result: 'ok' },
        { name: 'review', summary: 'uncommitted', isError: false, result: 'Review started in the background.' },
      ],
    }),
    true,
  );

  // Turn with a failed review call should be reviewed
  const turn3 = state.nextTurn();
  assert.equal(
    state.shouldReview({
      turnIndex: turn3,
      hadToolCalls: true,
      assistantTextLength: 200,
      toolUses: [{ name: 'review', summary: 'uncommitted', isError: true, result: 'Error: invalid target' }],
    }),
    true,
  );

  // Turn with completed inline review findings (e.g. non-interactive / RPC mode) should be reviewed
  const turn4 = state.nextTurn();
  assert.equal(
    state.shouldReview({
      turnIndex: turn4,
      hadToolCalls: true,
      assistantTextLength: 200,
      toolUses: [{ name: 'review', summary: 'uncommitted', isError: false, result: 'Code review findings: APPROVE with suggestions\n1. src/a.ts: bug' }],
    }),
    true,
  );

  // Turn with undelivered steering (no review was running) should be reviewed
  const turn5 = state.nextTurn();
  assert.equal(
    state.shouldReview({
      turnIndex: turn5,
      hadToolCalls: true,
      assistantTextLength: 200,
      toolUses: [{ name: "review", summary: "steer: focus on security", isError: false, result: "No review is currently running, so there is nothing to steer." }],
    }),
    true,
  );
});
