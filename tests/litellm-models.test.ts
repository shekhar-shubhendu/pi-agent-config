import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fetchLiteLlmModels, mergeModelMetadata, normalizeModel } from '../extensions/lib/litellm-models.ts';

test('fetchLiteLlmModels enriches /v1/models with /v1/model/info and /model_group/info', async () => {
  const seenUrls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url === 'https://gateway.test/v1/models') {
      return Response.json({
        object: 'list',
        data: [
          { id: 'vision-model', object: 'model', mode: 'chat' },
          { id: 'text-model', object: 'model', mode: 'chat' },
          { id: 'group-only-vision', object: 'model', mode: 'chat' },
        ],
      });
    }
    if (url === 'https://gateway.test/v1/model/info') {
      return Response.json({
        data: [
          {
            model_name: 'vision-model',
            model_info: {
              supports_vision: true,
              supports_reasoning: true,
              max_input_tokens: 1_000_000,
              max_output_tokens: 65_536,
              input_cost_per_token: 0.000001,
              output_cost_per_token: 0.000002,
            },
          },
          {
            model_name: 'text-model',
            model_info: {
              supports_vision: false,
              supports_reasoning: false,
              max_input_tokens: 32_768,
              max_output_tokens: 4_096,
            },
          },
        ],
      });
    }
    if (url === 'https://gateway.test/model_group/info') {
      return Response.json({
        data: [
          {
            model_group: 'group-only-vision',
            supports_vision: true,
            supports_reasoning: false,
            max_input_tokens: 200_000,
            max_output_tokens: 16_384,
            input_cost_per_token: 0.000003,
            output_cost_per_token: 0.000006,
          },
          {
            model_group: 'text-model',
            supports_vision: false,
            max_input_tokens: null,
          },
        ],
      });
    }
    return new Response('not found', { status: 404 });
  };

  const models = await fetchLiteLlmModels('https://gateway.test/v1', 'secret', undefined, mockFetch);
  assert.deepEqual(models.map((m) => m.id), ['group-only-vision', 'text-model', 'vision-model']);

  const [groupVision, textModel, visionModel] = models;
  assert.deepEqual(visionModel.input, ['text', 'image']);
  assert.equal(visionModel.reasoning, true);
  assert.equal(visionModel.contextWindow, 1_000_000);
  assert.equal(visionModel.maxTokens, 65_536);
  assert.equal(visionModel.cost.input, 1);
  assert.equal(visionModel.cost.output, 2);

  assert.deepEqual(textModel.input, ['text']);
  assert.equal(textModel.reasoning, false);
  assert.equal(textModel.contextWindow, 32_768);
  assert.equal(textModel.maxTokens, 4_096);

  assert.deepEqual(groupVision.input, ['text', 'image']);
  assert.equal(groupVision.contextWindow, 200_000);
  assert.equal(groupVision.maxTokens, 16_384);
  assert.equal(groupVision.cost.input, 3);
  assert.equal(groupVision.cost.output, 6);

  assert.ok(seenUrls.includes('https://gateway.test/v1/model/info'));
  assert.ok(seenUrls.includes('https://gateway.test/model_group/info'));
});

test('fetchLiteLlmModels falls back to root /model/info on 404 and degrades gracefully when enrichment fails', async () => {
  const seenUrls: string[] = [];
  const fallbackFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url === 'https://gateway.test/v1/models') {
      return Response.json({ data: [{ id: 'm1' }] });
    }
    if (url === 'https://gateway.test/v1/model/info') {
      return new Response('missing', { status: 404 });
    }
    if (url === 'https://gateway.test/model/info') {
      return Response.json({ data: [{ model_name: 'm1', model_info: { supports_vision: true } }] });
    }
    return new Response('forbidden', { status: 403 });
  };

  const models = await fetchLiteLlmModels('https://gateway.test/v1', undefined, undefined, fallbackFetch);
  assert.deepEqual(models[0]?.input, ['text', 'image']);
  assert.ok(seenUrls.includes('https://gateway.test/model/info'));

  const forbiddenFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === 'https://gateway.test/v1/models') {
      return Response.json({ data: [{ id: 'm1', max_input_tokens: 64_000 }] });
    }
    return new Response('forbidden', { status: 403 });
  };
  const degraded = await fetchLiteLlmModels('https://gateway.test/v1', undefined, undefined, forbiddenFetch);
  assert.deepEqual(degraded[0]?.input, ['text']);
  assert.equal(degraded[0]?.contextWindow, 64_000);
});

test('mergeModelMetadata aggregates multiple deployments for the same model_name without overwriting values with null', () => {
  const merged = mergeModelMetadata(
    [{ id: 'multi' }],
    [
      { model_name: 'multi', model_info: { supports_vision: false, max_input_tokens: 100_000 } },
      { model_name: 'multi', model_info: { supports_vision: true, max_output_tokens: 8_192 } },
    ],
    [{ model_group: 'multi', max_input_tokens: null, supports_vision: false }],
  );
  const normalized = normalizeModel(merged[0]!);
  assert.ok(normalized);
  assert.deepEqual(normalized.input, ['text', 'image']);
  assert.equal(normalized.contextWindow, 100_000);
  assert.equal(normalized.maxTokens, 8_192);
});

test('Pi CLI /litellm refresh and /litellm models images detect image-capable models from /model/info', { timeout: 25000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-litellm-models-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));

  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') {
      return res.end(JSON.stringify({
        data: [
          { id: 'img-model', object: 'model', mode: 'chat' },
          { id: 'txt-model', object: 'model', mode: 'chat' },
        ],
      }));
    }
    if (req.url === '/v1/model/info') {
      return res.end(JSON.stringify({
        data: [
          { model_name: 'img-model', model_info: { supports_vision: true, supports_reasoning: true } },
          { model_name: 'txt-model', model_info: { supports_vision: false, supports_reasoning: false } },
        ],
      }));
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const provider = 'models-test';
  await writeFile(join(dir, 'litellm.json'), JSON.stringify({ baseUrl, provider, apiKeyEnv: 'MOCK_MODELS_KEY' }));

  const extension = fileURLToPath(new URL('../extensions/litellm.ts', import.meta.url));
  const rpc = spawn(
    'pi',
    ['--agent-dir', dir, '-ne', '-e', extension, '-ns', '--no-session', '--mode', 'rpc'],
    { cwd: dir, env: { ...process.env, MOCK_MODELS_KEY: 'test-key' } },
  );
  t.after(() => rpc.kill());

  const lines = createInterface({ input: rpc.stdout })[Symbol.asyncIterator]();
  const notifications: string[] = [];
  async function until(check: (e: Record<string, unknown>) => boolean) {
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, 'Pi exited before the expected UI event');
      const event = JSON.parse(line.value) as Record<string, unknown>;
      if (event.method === 'notify' && typeof event.message === 'string') {
        notifications.push(event.message);
      }
      if (check(event)) return;
    }
  }

  const send = (msg: unknown) => rpc.stdin.write(JSON.stringify(msg) + '\n');
  send({ type: 'prompt', message: '/litellm refresh' });
  await until(() => notifications.some((m) => m.includes('1 with image support')));

  send({ type: 'prompt', message: '/litellm models images' });
  await until(() => notifications.some((m) => m.includes('LiteLLM image-capable models (1/2): img-model [image, reasoning]')));

  rpc.kill();

  const snapshot = JSON.parse(await readFile(join(dir, 'litellm-models.json'), 'utf8'));
  const imgEntry = snapshot.models.find((m: { id: string }) => m.id === 'img-model');
  const txtEntry = snapshot.models.find((m: { id: string }) => m.id === 'txt-model');
  assert.deepEqual(imgEntry.input, ['text', 'image']);
  assert.equal(imgEntry.reasoning, true);
  assert.deepEqual(txtEntry.input, ['text']);

  const listResult = await promisify(execFile)(
    'pi',
    ['--agent-dir', dir, '-ne', '-e', extension, '-ns', '-nt', '--no-session', '--list-models', provider],
    { cwd: dir, env: { ...process.env, MOCK_MODELS_KEY: 'test-key' }, timeout: 15000 },
  );
  assert.match(listResult.stdout, /img-model\s+.*\byes\s+yes\b/);
  assert.match(listResult.stdout, /txt-model\s+.*\bno\s+no\b/);
});

test('Pi catalog refresh keeps cached LiteLLM models without a key and explicit refresh still reports errors', { timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-litellm-missing-key-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let requests = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    res.writeHead(401);
    res.end('API key required');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const apiKeyEnv = 'PI_TEST_LITELLM_MISSING_KEY';
  await writeFile(join(dir, 'litellm.json'), JSON.stringify({ baseUrl, apiKeyEnv }));
  await writeFile(join(dir, 'litellm-models.json'), JSON.stringify({
    version: 1, provider: 'litellm', baseUrl, fetchedAt: new Date().toISOString(),
    models: [normalizeModel({ id: 'cached-model' })],
  }));
  const probe = join(dir, 'catalog-probe.ts');
  await writeFile(probe, `
    export default (pi) => {
      pi.registerCommand('catalog-probe', {
        description: 'Exercise the same catalog refresh used by /model',
        async handler(_args, ctx) {
          const { errors } = await ctx.modelRegistry.refresh({ providers: ['litellm'], allowNetwork: true });
          ctx.ui.notify(JSON.stringify({
            cached: !!ctx.modelRegistry.find('litellm', 'cached-model'),
            error: errors.get('litellm')?.message ?? null,
          }));
        },
      });
    };
  `);
  const extension = fileURLToPath(new URL('../extensions/litellm.ts', import.meta.url));
  const env = { ...process.env };
  delete env[apiKeyEnv];
  const rpc = spawn('pi', ['--agent-dir', dir, '-ne', '-e', extension, '-e', probe, '-ns', '--no-session', '--mode', 'rpc'], { cwd: dir, env });
  t.after(() => rpc.kill());
  const lines = createInterface({ input: rpc.stdout })[Symbol.asyncIterator]();
  async function notifyFor(command: string): Promise<string> {
    rpc.stdin.write(JSON.stringify({ type: 'prompt', message: command }) + '\n');
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, 'Pi exited before the expected UI event');
      const event = JSON.parse(line.value);
      if (event.method === 'notify' && typeof event.message === 'string') return event.message;
    }
  }
  assert.deepEqual(JSON.parse(await notifyFor('/catalog-probe')), { cached: true, error: null });
  assert.equal(requests, 0, 'automatic refresh must not contact the gateway without a key');
  assert.match(await notifyFor('/litellm refresh'), /LiteLLM refresh failed:.*401/);
  assert.ok(requests > 0, 'explicit refresh must still contact the gateway');
});

test('fetchLiteLlmModels rejects cleanly on abort without unhandled rejections from optional metadata calls', async () => {
  const controller = new AbortController();
  let aborted = false;
  const mockFetch: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      aborted = true;
      reject(new DOMException('The operation was aborted', 'AbortError'));
    }, { once: true });
  });

  const promise = fetchLiteLlmModels('https://gateway.test/v1', 'secret', controller.signal, mockFetch);
  controller.abort();
  await assert.rejects(promise, { name: 'AbortError' });
  assert.equal(aborted, true);
});
