import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LITELLM_RETRY_POLICY, fetchWithRetry, isRetryableStatus, retryDelaysFromPolicy } from '../extensions/lib/litellm-retry.ts';
import { fetchLiteLlmModels } from '../extensions/lib/litellm-models.ts';

test('isRetryableStatus recognizes transient statuses only', () => {
  for (const status of [408, 429, 500, 502, 503, 504, 525, 599]) {
    assert.equal(isRetryableStatus(status), true, `expected ${status} to be retryable`);
  }
  for (const status of [400, 401, 403, 404, 409, 422]) {
    assert.equal(isRetryableStatus(status), false, `expected ${status} not to be retryable`);
  }
});

test('fetchWithRetry retries transient 5xx then returns the successful response', async () => {
  let calls = 0;
  const request: typeof fetch = async () => {
    calls += 1;
    if (calls < 3) return new Response('busy', { status: 503 });
    return Response.json({ ok: true });
  };
  const response = await fetchWithRetry(request, 'https://gateway.test/models', {}, { delays: [5, 5, 5], timeoutMs: 1000 });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls, 3);
});

test('fetchWithRetry does not retry non-transient statuses', async () => {
  let calls = 0;
  const request: typeof fetch = async () => {
    calls += 1;
    return new Response('nope', { status: 401 });
  };
  const response = await fetchWithRetry(request, 'https://gateway.test/models', {}, { delays: [5, 5, 5], timeoutMs: 1000 });
  assert.equal(response.status, 401);
  assert.equal(calls, 1);
});

test('fetchWithRetry surfaces abort during backoff sleep without retrying again', async () => {
  const controller = new AbortController();
  let calls = 0;
  const request: typeof fetch = async () => {
    calls += 1;
    return new Response('busy', { status: 503 });
  };
  const promise = fetchWithRetry(request, 'https://gateway.test/models', {}, {
    delays: [50, 50, 50],
    timeoutMs: 1000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(promise, { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('fetchLiteLlmModels retries a 503 /models response with the supplied delays', async () => {
  let modelCalls = 0;
  const request: typeof fetch = async (input) => {
    const url = String(input);
    if (url === 'https://gateway.test/v1/models') {
      modelCalls += 1;
      if (modelCalls < 2) return new Response('busy', { status: 503 });
      return Response.json({ data: [{ id: 'm1' }] });
    }
    return new Response('not found', { status: 404 });
  };

  const models = await fetchLiteLlmModels('https://gateway.test/v1', undefined, undefined, request, [5, 5, 5]);
  assert.deepEqual(models.map((m) => m.id), ['m1']);
  assert.equal(modelCalls, 2);
});

test('retryDelaysFromPolicy mirrors native settings.retry exponential backoff', () => {
  assert.deepEqual(
    retryDelaysFromPolicy(DEFAULT_LITELLM_RETRY_POLICY),
    [2_000, 4_000, 8_000],
  );
  assert.deepEqual(
    retryDelaysFromPolicy({ enabled: true, maxRetries: 5, baseDelayMs: 1_000, maxAgentDelayMs: 3_000 }),
    [1_000, 2_000, 3_000, 3_000, 3_000],
  );
  assert.deepEqual(
    retryDelaysFromPolicy({ enabled: false, maxRetries: 3, baseDelayMs: 1_000, maxAgentDelayMs: 10_000 }),
    [],
  );
});
