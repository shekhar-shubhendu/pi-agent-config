import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { stripAnsi } from '../extensions/lib/status-ui.ts';

test('Freehand, Gitleaks, and LiteLLM selections are persisted across sessions', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-persist-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));

  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    const sse = {
      id: 'id',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'test-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    };
    res.end(`data: ${JSON.stringify(sse)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const provider = 'persist-test';
  const models = ['model-1', 'model-2'].map((id) => ({
    id,
    name: id,
    reasoning: false,
    input: ['text'],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
  }));
  const config = {
    baseUrl,
    provider,
    apiKeyEnv: 'MOCK_PERSIST_KEY',
  };

  const save = (file: string, data: unknown) => writeFile(join(dir, file), JSON.stringify(data));
  await save('litellm.json', config);
  await save('litellm-models.json', { baseUrl, provider, models });

  const extensions = ['freehand-like', 'gitleaks-guard', 'litellm'].flatMap((name) => [
    '-e',
    fileURLToPath(new URL(`../extensions/${name}.ts`, import.meta.url)),
  ]);

  // Inspect Pi's live tool list rather than inferring tool access from the prompt.
  const probe = join(dir, 'tool-probe.ts');
  await writeFile(probe, `export default function (pi) {
    pi.registerCommand('probe-tools', { handler: async (_, ctx) =>
      ctx.ui.notify('tools:' + JSON.stringify(pi.getActiveTools())) });
  }`);
  extensions.push('-e', probe);
  async function checkTools(
    send: (message: unknown) => void,
    until: (check: (event: Record<string, unknown>) => boolean) => Promise<void>,
    present: string[],
    absent: string[],
  ) {
    send({ type: 'prompt', message: '/probe-tools' });
    await until(e => {
      if (typeof e.message !== 'string' || !e.message.startsWith('tools:')) return false;
      const tools = JSON.parse(e.message.slice(6));
      for (const name of present) assert.ok(tools.includes(name), `missing ${name}: ${tools}`);
      for (const name of absent) assert.ok(!tools.includes(name), `unexpected ${name}: ${tools}`);
      return true;
    });
  }

  // Session 1: Start with default model-1, toggle freehand off, toggle gitleaks off, switch model to model-2
  {
    const rpc = spawn(
      'pi',
      ['--agent-dir', dir, '-ne', ...extensions, '-ns', '--no-session', '--mode', 'rpc', '--model', `${provider}/model-1`],
      { cwd: dir, env: { ...process.env, MOCK_PERSIST_KEY: 'test-key' } },
    );
    t.after(() => rpc.kill());
    const lines = createInterface({ input: rpc.stdout })[Symbol.asyncIterator]();
    async function until(check: (e: Record<string, unknown>) => boolean) {
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, 'Pi exited before the expected UI event');
        if (check(JSON.parse(line.value))) return;
      }
    }

    const statuses = new Set<string>();
    await until((e) => {
      if (e.method === 'setStatus') statuses.add(stripAnsi(String(e.statusText ?? '')).trim());
      return ['● FreeHand on', '● Gitleaks on', '● LiteLLM model-1'].every((x) => statuses.has(x));
    });

    const send = (msg: unknown) => rpc.stdin.write(JSON.stringify(msg) + '\n');
    await checkTools(send, until, ['bash', 'context'], ['read', 'edit', 'write']);
    send({ type: 'prompt', message: '/freehand off' });
    await until((e) => stripAnsi(String(e.statusText ?? '')).trim() === '○ FreeHand off');
    await checkTools(send, until, ['bash', 'read', 'edit', 'write'], ['context']);

    send({ type: 'prompt', message: '/gitleaks off' });
    await until((e) => stripAnsi(String(e.statusText ?? '')).trim() === '○ Gitleaks off');

    send({ type: 'set_model', provider, modelId: 'model-2' });
    await until((e) => stripAnsi(String(e.statusText ?? '')).trim() === '● LiteLLM model-2');

    rpc.kill();
  }

  // Verify that settings.json was written and separate json files were NOT created
  const settingsJson = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
  assert.equal(settingsJson.freehand, false);
  assert.equal(settingsJson.gitleaks, false);
  assert.equal(settingsJson.litellm?.model, 'model-2');
  assert.equal(settingsJson.defaultModel, 'model-2');
  assert.equal(settingsJson.defaultProvider, provider);

  // Session 2: Start a new session WITHOUT specifying --model; it should restore:
  // - FreeHand: off
  // - Gitleaks: off
  // - LiteLLM: model-2
  {
    const rpc = spawn(
      'pi',
      ['--agent-dir', dir, '-ne', ...extensions, '-ns', '--no-session', '--mode', 'rpc', '--tools', 'bash,read,context'],
      { cwd: dir, env: { ...process.env, MOCK_PERSIST_KEY: 'test-key' } },
    );
    t.after(() => rpc.kill());
    const lines = createInterface({ input: rpc.stdout })[Symbol.asyncIterator]();
    async function until(check: (e: Record<string, unknown>) => boolean) {
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, 'Pi exited before the expected UI event');
        if (check(JSON.parse(line.value))) return;
      }
    }

    const statuses = new Set<string>();
    await until((e) => {
      if (e.method === 'setStatus') statuses.add(stripAnsi(String(e.statusText ?? '')).trim());
      return ['○ FreeHand off', '○ Gitleaks off', '● LiteLLM model-2'].every((x) => statuses.has(x));
    });

    const send = (msg: unknown) => rpc.stdin.write(JSON.stringify(msg) + '\n');
    send({ type: 'prompt', message: '/litellm model model-1' });
    await until((e) => stripAnsi(String(e.statusText ?? '')).trim() === '● LiteLLM model-1');

    send({ type: 'prompt', message: '/freehand on' });
    await until((e) => stripAnsi(String(e.statusText ?? '')).trim() === '● FreeHand on');
    await checkTools(send, until, ['bash', 'context'], ['read', 'edit', 'write']);
    send({ type: 'prompt', message: '/freehand off' });
    await until((e) => stripAnsi(String(e.statusText ?? '')).trim() === '○ FreeHand off');
    await checkTools(send, until, ['bash', 'read'], ['edit', 'write', 'context']);
    send({ type: 'prompt', message: '/freehand on' });
    await until((e) => stripAnsi(String(e.statusText ?? '')).trim() === '● FreeHand on');

    send({ type: 'prompt', message: '/gitleaks on' });
    await until((e) => stripAnsi(String(e.statusText ?? '')).trim() === '● Gitleaks on');

    rpc.kill();
  }

  // Session 3: Verify that model-1, freehand on, and gitleaks on are persisted in settings.json
  const updatedSettings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
  assert.equal(updatedSettings.freehand, true);
  assert.equal(updatedSettings.gitleaks, true);
  assert.equal(updatedSettings.litellm?.model, 'model-1');
  assert.equal(updatedSettings.defaultModel, 'model-1');
  assert.equal(updatedSettings.defaultProvider, provider);

  {
    const rpc = spawn(
      'pi',
      ['--agent-dir', dir, '-ne', ...extensions, '-ns', '--no-session', '--mode', 'rpc'],
      { cwd: dir, env: { ...process.env, MOCK_PERSIST_KEY: 'test-key' } },
    );
    t.after(() => rpc.kill());
    const lines = createInterface({ input: rpc.stdout })[Symbol.asyncIterator]();
    async function until(check: (e: Record<string, unknown>) => boolean) {
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, 'Pi exited before the expected UI event');
        if (check(JSON.parse(line.value))) return;
      }
    }

    const statuses = new Set<string>();
    await until((e) => {
      if (e.method === 'setStatus') statuses.add(stripAnsi(String(e.statusText ?? '')).trim());
      return ['● FreeHand on', '● Gitleaks on', '● LiteLLM model-1'].every((x) => statuses.has(x));
    });

    rpc.kill();
  }
});
