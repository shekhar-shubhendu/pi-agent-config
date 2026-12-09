import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSelectableModelItems,
  resolveReviewerModelSpec,
  selectModelFromList,
} from '../extensions/lib/model-list.ts';

const model = (provider: string, id: string, name?: string) => ({ provider, id, ...(name ? { name } : {}) });

function registry(available: ReturnType<typeof model>[], all: ReturnType<typeof model>[] = available) {
  return { getAvailable: () => available, getAll: () => all } as never;
}

test('buildSelectableModelItems lists the session default first', () => {
  const items = buildSelectableModelItems(registry([model('anthropic', 'claude-opus-4-6')]), undefined);
  assert.equal(items[0].spec, undefined);
  assert.match(items[0].id, /session default/i);
  assert.equal(items[0].authConfigured, true);
});

test('buildSelectableModelItems sorts the current model first and marks it', () => {
  const items = buildSelectableModelItems(
    registry([model('anthropic', 'a-model'), model('openai', 'b-model'), model('google', 'c-model')]),
    'openai/b-model',
  );
  assert.equal(items[0].spec, undefined);
  assert.equal(items[1].spec, 'openai/b-model');
  assert.deepEqual(items.slice(2).map((i) => i.spec), ['anthropic/a-model', 'google/c-model']);
});

test('buildSelectableModelItems lists only models with configured auth when any exist', () => {
  const items = buildSelectableModelItems(
    registry([model('anthropic', 'ready')], [model('anthropic', 'ready'), model('openai', 'needs-auth')]),
    undefined,
  );
  assert.deepEqual(items.map((i) => i.spec), [undefined, 'anthropic/ready']);
  assert.equal(items[1].authConfigured, true);
});

test('buildSelectableModelItems marks every model as unauthenticated when none are available', () => {
  const items = buildSelectableModelItems(registry([], [model('openai', 'needs-auth')]), undefined);
  assert.equal(items.find((i) => i.spec === 'openai/needs-auth')?.authConfigured, false);
});

test('buildSelectableModelItems falls back to all models when none are available', () => {
  const items = buildSelectableModelItems(registry([], [model('local', 'llama')]), undefined);
  assert.deepEqual(items.map((i) => i.spec), [undefined, 'local/llama']);
});

test('buildSelectableModelItems search text covers id, provider and display name', () => {
  const items = buildSelectableModelItems(registry([model('anthropic', 'claude-opus-4-6', 'Opus 4.6')]), undefined);
  const entry = items.find((i) => i.spec === 'anthropic/claude-opus-4-6');
  assert.ok(entry);
  assert.match(entry.searchText, /claude-opus-4-6/);
  assert.match(entry.searchText, /anthropic/);
  assert.match(entry.searchText, /Opus 4\.6/);
});

test('search text does not repeat a display name identical to the id', () => {
  const items = buildSelectableModelItems(registry([model('anthropic', 'same-name', 'same-name')]), undefined);
  const entry = items.find((i) => i.spec === 'anthropic/same-name');
  assert.ok(entry);
  assert.equal(entry.name, undefined);
  assert.equal(entry.searchText, 'same-name anthropic anthropic/same-name');
});

test('selectModelFromList marks the current model and returns the pick', async () => {
  const items = buildSelectableModelItems(
    registry([model('anthropic', 'a'), model('openai', 'b')]),
    'openai/b',
  );
  let labels: string[] = [];
  const pick = await selectModelFromList(items, items, 'openai/b', async (l) => {
    labels = l;
    return 'openai/b (current)';
  });
  assert.deepEqual(pick, { cancelled: false, spec: 'openai/b', authConfigured: true });
  assert.ok(labels.includes('(Use session default)'));
  assert.ok(labels.includes('openai/b (current)'));
});

test('selectModelFromList falls back to the full list when the filter matches nothing', async () => {
  const items = buildSelectableModelItems(registry([model('anthropic', 'a')]), undefined);
  const pick = await selectModelFromList(items, [], undefined, async (labels) => {
    assert.equal(labels.length, items.length);
    return undefined;
  });
  assert.deepEqual(pick, { cancelled: true });
});

test('selectModelFromList returns cancelled for an unknown label', async () => {
  const items = buildSelectableModelItems(registry([model('anthropic', 'a')]), undefined);
  const pick = await selectModelFromList(items, items, undefined, async () => 'not-a-label');
  assert.deepEqual(pick, { cancelled: true });
});

test('resolveReviewerModelSpec prefers exact provider/id and falls back to bare ids', () => {
  const available = [{ provider: 'anthropic', id: 'claude-opus-4-6' }];
  const all = [...available, { provider: 'openai', id: 'gpt-5' }];

  assert.deepEqual(resolveReviewerModelSpec('anthropic/claude-opus-4-6', available, all), {
    ok: true,
    spec: 'anthropic/claude-opus-4-6',
    provider: 'anthropic',
    id: 'claude-opus-4-6',
    authConfigured: true,
  });
  assert.equal(resolveReviewerModelSpec('gpt-5', available, all).ok, true);
  assert.equal(resolveReviewerModelSpec('gpt-5', available, all).ok && resolveReviewerModelSpec('gpt-5', available, all).authConfigured, false);
  assert.equal(resolveReviewerModelSpec('nope', available, all).ok, false);
  assert.match(
    resolveReviewerModelSpec('opus', available, all).ok === false ? resolveReviewerModelSpec('opus', available, all).error : '',
    /Did you mean/,
  );
});
