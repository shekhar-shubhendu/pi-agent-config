import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  mutateSettings,
  parseToggle,
  readSettings,
  readSettingsWithWarnings,
  readToggle,
  defaultSettingsPath,
  registerSettingValidator,
  settingWarnings,
  updateSetting,
  updateSettings,
  watchSettings,
  writeToggle,
} from '../extensions/lib/settings.ts';

const SETTINGS_MODULE = fileURLToPath(new URL('../extensions/lib/settings.ts', import.meta.url));

async function tempSettings(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pi-settings-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  return join(dir, 'settings.json');
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
}

test('readSettings tolerates a missing, malformed, or non-object file', async (t) => {
  const file = await tempSettings(t);
  assert.deepEqual(readSettings(file), {});

  await writeFile(file, 'not json');
  assert.deepEqual(readSettings(file), {});

  await writeFile(file, '[1, 2, 3]');
  assert.deepEqual(readSettings(file), {});
});

test('updateSetting preserves unrelated keys and leaves no temp files behind', async (t) => {
  const file = await tempSettings(t);
  await writeFile(file, JSON.stringify({ defaultModel: 'keep-me', reviewer: { model: 'x/y' } }, null, 2));

  assert.deepEqual(updateSetting('freehand', false, { path: file }), { ok: true });
  assert.deepEqual(await readJson(file), {
    defaultModel: 'keep-me',
    reviewer: { model: 'x/y' },
    freehand: false,
  });

  // Atomic writes go through a temp file in the same directory; it must be gone.
  const leftovers = (await readdir(join(file, '..'))).filter((name) => name !== 'settings.json');
  assert.deepEqual(leftovers, []);

  const raw = await readFile(file, 'utf8');
  assert.doesNotThrow(() => JSON.parse(raw));
  assert.ok(raw.endsWith('\n'));

  // The file is created when it does not exist yet, including its directory.
  const nested = join(file, '..', 'nested', 'settings.json');
  assert.deepEqual(updateSettings({ a: 1 }, { path: nested }), { ok: true });
  assert.deepEqual(await readJson(nested), { a: 1 });
});

test('updateSetting removes a key when the value is undefined', async (t) => {
  const file = await tempSettings(t);
  await writeFile(file, JSON.stringify({ gitleaks: true, reviewer: { model: 'x/y' } }));

  assert.deepEqual(updateSetting('gitleaks', undefined, { path: file }), { ok: true });
  assert.deepEqual(await readJson(file), { reviewer: { model: 'x/y' } });
});

test('a malformed settings file is never overwritten', async (t) => {
  const file = await tempSettings(t);
  const broken = '{ "defaultModel": "x", ';
  await writeFile(file, broken);

  const result = updateSetting('freehand', false, { path: file });
  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.error : '', /not valid JSON/);
  assert.equal(await readFile(file, 'utf8'), broken);
});

test('mutateSettings applies a nested patch without clobbering sibling blocks', async (t) => {
  const file = await tempSettings(t);
  await writeFile(file, JSON.stringify({ litellm: { other: 'keep' }, advisor: { enabled: true } }));

  const result = mutateSettings((current) => {
    const block = { ...(current.litellm as Record<string, unknown>), model: 'new-model' };
    return { litellm: block };
  }, { path: file });

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(await readJson(file), {
    litellm: { other: 'keep', model: 'new-model' },
    advisor: { enabled: true },
  });
});

test('validators reject bad writes and warn on bad reads', async (t) => {
  const key = `validator-test-${process.pid}`;
  registerSettingValidator(key, (value) =>
    value === 'good' ? undefined : `expected "good", got ${JSON.stringify(value)}`);

  const file = await tempSettings(t);
  const rejected = updateSetting(key, 'bad', { path: file });
  assert.equal(rejected.ok, false);
  assert.match(rejected.ok === false ? rejected.error : '', new RegExp(`settings\\.json "${key}"`));
  assert.equal(await readFile(file, 'utf8').catch(() => ''), '');

  // A hand-edited bad value still reads, and is reported instead of silently defaulting.
  await writeFile(file, JSON.stringify({ [key]: 'bad' }));
  assert.deepEqual(settingWarnings([key], file), [`settings.json "${key}": expected "good", got "bad"`]);
  assert.deepEqual(readSettingsWithWarnings(file).warnings, [`settings.json "${key}": expected "good", got "bad"`]);
  assert.equal(readSettingsWithWarnings(file).malformed, false);

  assert.deepEqual(updateSetting(key, 'good', { path: file }), { ok: true });
  assert.deepEqual(settingWarnings([key], file), []);
});

test('toggle helpers accept both stored shapes', () => {
  assert.equal(parseToggle(true, false), true);
  assert.equal(parseToggle(false, true), false);
  assert.equal(parseToggle({ enabled: true }, false), true);
  assert.equal(parseToggle({ enabled: false }, true), false);
  assert.equal(parseToggle('nonsense', true), true);
  assert.equal(parseToggle(undefined, false), false);
});

test('readToggle and writeToggle round-trip through settings.json', async (t) => {
  const file = await tempSettings(t);
  assert.equal(readToggle('freehand', true, file), true);
  assert.deepEqual(writeToggle('freehand', false, { path: file }), { ok: true });
  assert.equal(readToggle('freehand', true, file), false);
});

test('a held lock times out instead of dropping the write', async (t) => {
  const file = await tempSettings(t);
  const lock = `${file}.lock`;
  await writeFile(lock, 'someone-else\n');

  const result = updateSetting('freehand', false, { path: file, lockTimeoutMs: 50 });
  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.error : '', /timed out/);

  // Release it and confirm a later write succeeds.
  await rm(lock);
  await updateSettings({}, { path: file });
  assert.deepEqual(updateSetting('freehand', false, { path: file }), { ok: true });
});

test('a stale lock from a crashed process is broken', async (t) => {
  const file = await tempSettings(t);
  const lock = `${file}.lock`;
  await writeFile(lock, 'dead-pid\n');
  const old = new Date(Date.now() - 60_000);
  await utimes(lock, old, old);

  assert.deepEqual(updateSetting('freehand', false, { path: file }), { ok: true });
  assert.deepEqual(await readJson(file), { freehand: false });
});

test('concurrent writers in separate processes do not lose updates', { timeout: 30000 }, async (t) => {
  const file = await tempSettings(t);
  await writeFile(file, '{}\n');

  const script = `
    import { updateSetting } from ${JSON.stringify(SETTINGS_MODULE)};
    const [key, value, path] = process.argv.slice(1);
    const result = updateSetting(key, value, { path });
    if (!result.ok) { console.error(result.error); process.exit(1); }
  `;
  const keys = Array.from({ length: 8 }, (_, index) => `k${index}`);

  await Promise.all(
    keys.map(
      (key) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '--eval', script, key, key, file], {
            stdio: ['ignore', 'ignore', 'pipe'],
          });
          let stderr = '';
          child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
          child.on('error', reject);
          child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${key} failed: ${stderr}`))));
        }),
    ),
  );

  const saved = await readJson(file);
  assert.deepEqual(Object.keys(saved).sort(), keys.sort());
  for (const key of keys) assert.equal(saved[key], key);
  assert.deepEqual((await readdir(join(file, '..'))).filter((name) => name !== 'settings.json'), []);
});

test('defaultSettingsPath follows PI_CODING_AGENT_DIR like Pi does', () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = '/tmp/pi-agent-dir-test';
    assert.equal(defaultSettingsPath(), join('/tmp/pi-agent-dir-test', 'settings.json'));

    // The value must not be cached at module load: `--agent-dir` is applied after.
    process.env.PI_CODING_AGENT_DIR = '~/custom-agent';
    assert.equal(defaultSettingsPath(), join(homedir(), 'custom-agent', 'settings.json'));
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test('watchSettings reports external edits once, per changed key', { timeout: 15000 }, async (t) => {
  const file = await tempSettings(t);
  await writeFile(file, JSON.stringify({ freehand: true, reviewer: { model: 'x/y' } }));

  const changes: string[][] = [];
  const unsubscribe = watchSettings((change) => changes.push(change.keys), { path: file, debounceMs: 5 });
  t.after(unsubscribe);

  await updateSetting('freehand', false, { path: file });
  await waitFor(() => changes.length > 0);
  assert.deepEqual(changes[0], ['freehand']);

  // Writing the same value again must not look like a change.
  await updateSetting('freehand', false, { path: file });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(changes.length, 1);

  await updateSetting('reviewer', { model: 'a/b' }, { path: file });
  await waitFor(() => changes.length > 1);
  assert.deepEqual(changes[1], ['reviewer']);

  unsubscribe();
  await updateSetting('freehand', true, { path: file });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(changes.length, 2);
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
