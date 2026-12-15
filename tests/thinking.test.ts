import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ADVISOR_CONFIG, buildAdvisorCompletions, loadAdvisorConfigFromFile, parseAdvisorConfig, saveAdvisorConfigToFile } from '../extensions/lib/advisor.ts';
import { buildReviewCompletions, loadReviewerConfig, parseReviewCommand, savePersistedReviewerThinking } from '../extensions/lib/reviewer.ts';
import { isThinkingLevel, parseThinkingLevelArg } from '../extensions/lib/thinking.ts';

test('parseThinkingLevelArg accepts levels and clear words, rejects others', () => {
  assert.deepEqual(parseThinkingLevelArg('High'), { ok: true, level: 'high' });
  assert.deepEqual(parseThinkingLevelArg(' off '), { ok: true, level: 'off' });
  assert.deepEqual(parseThinkingLevelArg('clear'), { ok: true, level: undefined });
  assert.deepEqual(parseThinkingLevelArg('reset'), { ok: true, level: undefined });
  const bad = parseThinkingLevelArg('extreme');
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? '' : bad.error, /Unknown thinking level "extreme"/);
  assert.equal(isThinkingLevel('max'), true);
  assert.equal(isThinkingLevel('ultra'), false);
});

test('advisor thinking defaults to unset and survives a settings round-trip', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-advisor-thinking-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');

  assert.equal(parseAdvisorConfig({}).thinking, undefined);
  assert.equal(parseAdvisorConfig({ thinking: 'bogus' }).thinking, undefined);
  assert.equal(parseAdvisorConfig({ thinking: 'high' }).thinking, 'high');

  assert.deepEqual(saveAdvisorConfigToFile(file, { ...DEFAULT_ADVISOR_CONFIG, thinking: 'medium' }), { ok: true });
  assert.equal(loadAdvisorConfigFromFile(file).thinking, 'medium');
  const saved = JSON.parse(await readFile(file, 'utf8')) as { advisor: Record<string, unknown> };
  assert.equal(saved.advisor.thinking, 'medium');

  assert.deepEqual(saveAdvisorConfigToFile(file, { ...DEFAULT_ADVISOR_CONFIG }), { ok: true });
  assert.equal(loadAdvisorConfigFromFile(file).thinking, undefined);
});

test('advisor completions offer thinking levels and clear', () => {
  assert.deepEqual(buildAdvisorCompletions('thinking ')?.map((i) => i.value).slice(0, 3), ['thinking clear', 'thinking off', 'thinking minimal']);
  assert.deepEqual(buildAdvisorCompletions('thinking hi')?.map((i) => i.value), ['thinking high']);
  assert.equal(buildAdvisorCompletions('thinking zz'), null);
});

test('reviewer thinking persists alongside model and enabled, and clears', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-reviewer-thinking-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  await writeFile(file, JSON.stringify({ reviewer: { model: 'openai/o3' } }, null, 2));

  savePersistedReviewerThinking(file, 'high');
  assert.deepEqual(loadReviewerConfig(file), { enabled: true, model: 'openai/o3', thinking: 'high' });

  savePersistedReviewerThinking(file, undefined);
  assert.deepEqual(loadReviewerConfig(file), { enabled: true, model: 'openai/o3', thinking: undefined });
});

test('parseReviewCommand recognizes thinking actions', () => {
  assert.deepEqual(parseReviewCommand('thinking'), { type: 'thinking-interactive' });
  assert.deepEqual(parseReviewCommand('thinking xhigh'), { type: 'thinking-set', level: 'xhigh' });
  assert.deepEqual(parseReviewCommand('thinking clear'), { type: 'thinking-set', level: undefined });
  assert.equal(parseReviewCommand('thinking nope').type, 'thinking-invalid');
});

test('buildReviewCompletions completes thinking levels', () => {
  assert.deepEqual(buildReviewCompletions('thinking', () => [])?.map((i) => i.value).slice(0, 2), ['thinking clear', 'thinking off']);
  const items = buildReviewCompletions('thinking m', () => []);
  assert.deepEqual(items?.map((i) => i.value), ['thinking minimal', 'thinking medium', 'thinking max']);
  assert.equal(buildReviewCompletions('thinking zz', () => []), null);
});

test('status pills show the thinking level in brackets only when one is set', async () => {
  const { formatAdvisorStatusPill, formatReviewerStatusPill, stripAnsi } = await import('../extensions/lib/status-ui.ts');
  assert.match(stripAnsi(formatAdvisorStatusPill(undefined, true, 'gpt-5', false, 'high')), /gpt-5 \[high\]/);
  assert.doesNotMatch(stripAnsi(formatAdvisorStatusPill(undefined, true, 'gpt-5')), /\[/);
  assert.match(stripAnsi(formatReviewerStatusPill(undefined, 'openai/o3', 0, undefined, 'xhigh')), /o3 \[xhigh\]/);
  assert.doesNotMatch(stripAnsi(formatReviewerStatusPill(undefined, 'openai/o3', 0)), /\[/);
});
