import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { withoutGeneratedFields } from '../extensions/lib/gitleaks-payload.ts';
import { stripAnsi } from '../extensions/lib/status-ui.ts';
import { setTimeout as delay } from 'node:timers/promises';

test('Gitleaks guard blocks a prompt containing a detected secret', { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-gitleaks-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));

  const fakeGitleaks = join(dir, 'fake-gitleaks');
  await writeFile(fakeGitleaks, `#!/bin/sh
input=$(cat)
# While the flag file exists, report a secret for every scanned provider payload.
if [ -f "${dir}/payload-flag" ] && case "$input" in *'"stream":true'*) true;; *) false;; esac; then
  printf '[{"RuleID":"fake-secret","Description":"test secret"}]'
  exit 0
fi
case "$input" in
  *BLOCKME*) printf '[{"RuleID":"fake-secret","Description":"test secret"}]' ;;
  *) printf '[]' ;;
esac
`);
  await chmod(fakeGitleaks, 0o755);

  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    res.setHeader('Content-Type', 'text/event-stream');
    const sse = {
      id: 'id',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gitleaks-test-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    };
    res.end(`data: ${JSON.stringify(sse)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const provider = 'gitleaks-test';
  const models = ['model-1', 'auto'].map((id) => ({
    id,
    name: id,
    reasoning: false,
    input: ['text'],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
  }));
  await writeFile(join(dir, 'litellm.json'), JSON.stringify({
    baseUrl,
    provider,
    apiKeyEnv: 'MOCK_GITLEAKS_KEY',
  }));
  await writeFile(join(dir, 'litellm-models.json'), JSON.stringify({ baseUrl, provider, models }));

  const litellm = fileURLToPath(new URL('../extensions/litellm.ts', import.meta.url));
  const guard = fileURLToPath(new URL('../extensions/gitleaks-guard.ts', import.meta.url));
  const pi = spawn('pi', [
    '--agent-dir', dir,
    '-ne',
    '-e', litellm,
    '-e', guard,
    '-ns',
    '--no-session',
    '--mode', 'rpc',
    '--model', `${provider}/model-1`,
  ], {
    cwd: dir,
    env: { ...process.env, MOCK_GITLEAKS_KEY: 'test-key', GITLEAKS_PATH: fakeGitleaks },
  });
  t.after(() => pi.kill());

  const stdout = createInterface({ input: pi.stdout })[Symbol.asyncIterator]();
  async function nextEvent() {
    const line = await stdout.next();
    assert.ok(!line.done, 'Pi exited before the expected RPC event');
    return JSON.parse(line.value) as Record<string, unknown>;
  }
  async function until(check: (event: Record<string, unknown>) => boolean) {
    for (;;) {
      const event = await nextEvent();
      if (check(event)) return event;
    }
  }

  await until((event) => event.method === 'setStatus' && stripAnsi(String(event.statusText ?? '')).trim() === '● Gitleaks on');
  const send = (message: unknown) => pi.stdin.write(`${JSON.stringify(message)}\n`);

  send({ type: 'prompt', message: 'clean request' });
  await until((event) => event.type === 'agent_end');
  assert.equal(requests.length, 1);

  send({ type: 'prompt', message: 'please process BLOCKME now' });
  await delay(800);
  assert.equal(requests.length, 1, 'a blocked prompt must not reach the provider');

  // A secret that only shows up in the assembled provider payload (here: any
  // payload, once the flag file exists) must stop the request before it is sent.
  await writeFile(join(dir, 'payload-flag'), '');
  send({ type: 'prompt', message: 'clean request' });
  await until((event) => event.type === 'agent_end');
  assert.equal(requests.length, 1, 'a blocked provider request must not reach the provider');
});

test('session id in prompt_cache_key is not reported as a secret', { timeout: 30000 }, async (t) => {
  const gitleaks = process.env.GITLEAKS_PATH?.trim() || 'gitleaks';
  if (spawnSync(gitleaks, ['version']).error) return t.skip('gitleaks is not installed');

  const payload = { model: 'm', stream: true, prompt_cache_key: '01a27ab6-52b5-7002-8cda-9b21dad87cb8' };
  const scan = (value: unknown) => spawnSync(gitleaks, ['detect', '--pipe', '--no-banner', '--report-format', 'json', '--report-path', '-', '--exit-code', '0', '--log-level', 'error'], { input: JSON.stringify(value), encoding: 'utf8' });
  const count = (result: ReturnType<typeof scan>) => JSON.parse(result.stdout || '[]').length;

  assert.equal(count(scan(payload)), 1, 'gitleaks flags the raw payload');
  assert.equal(count(scan(withoutGeneratedFields(payload))), 0);
  assert.deepEqual(Object.keys(payload), ['model', 'stream', 'prompt_cache_key'], 'the original payload is not mutated');
});
