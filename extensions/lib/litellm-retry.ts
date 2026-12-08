/**
 * Shared retry helper for LiteLLM gateway HTTP calls.
 *
 * Retry timing follows the same exponential backoff policy Pi uses for its
 * native agent retries (`settings.retry`): `baseDelayMs * 2^(attempt-1)`,
 * capped at `maxAgentDelayMs`. Transient HTTP statuses (408, 429, and 5xx)
 * and network failures are retried; aborts are terminal.
 */

export interface LiteLlmRetryPolicy {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxAgentDelayMs: number;
}

/** Native Pi retry defaults (`settings.retry`). */
export const DEFAULT_LITELLM_RETRY_POLICY: LiteLlmRetryPolicy = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 2000,
  maxAgentDelayMs: 60_000,
};

export function retryDelaysFromPolicy(policy: LiteLlmRetryPolicy): number[] {
  if (!policy.enabled || policy.maxRetries <= 0) return [];
  const delays: number[] = [];
  for (let attempt = 1; attempt <= policy.maxRetries; attempt++) {
    const delay = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
    const safeDelay = Number.isSafeInteger(delay) ? delay : Number.MAX_SAFE_INTEGER;
    delays.push(Math.min(safeDelay, policy.maxAgentDelayMs));
  }
  return delays;
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(signal?.reason ?? abortError());
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryFetchOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  delays?: readonly number[];
}

/**
 * Perform a fetch with bounded retries. Each attempt gets a fresh timeout, so
 * the timeout measures one attempt rather than the whole retry schedule.
 * Non-transient responses and aborts are returned/raised without retrying.
 */
export async function fetchWithRetry(
  request: typeof fetch,
  url: string,
  init: RequestInit = {},
  options: RetryFetchOptions = {},
): Promise<Response> {
  const delays = options.delays ?? retryDelaysFromPolicy(DEFAULT_LITELLM_RETRY_POLICY);
  const timeoutMs = options.timeoutMs ?? 30_000;

  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    const attemptSignal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

    let response: Response;
    try {
      response = await request(url, { ...init, signal: attemptSignal });
    } catch (error) {
      if (options.signal?.aborted || attempt >= delays.length) throw error;
      await sleep(delays[attempt], options.signal);
      continue;
    }

    if (response.ok || !isRetryableStatus(response.status) || attempt >= delays.length) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    await sleep(delays[attempt], options.signal);
  }
}
