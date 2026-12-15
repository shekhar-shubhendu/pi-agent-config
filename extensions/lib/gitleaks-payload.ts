/**
 * Payload helpers for the provider-request gate of `gitleaks-guard`.
 */

/**
 * Drops payload fields that Pi generates locally and that are not secrets.
 *
 * OpenAI Responses providers send `prompt_cache_key` set to the session id. Its
 * serialized form (`"prompt_cache_key":"<uuid>"`) matches gitleaks'
 * `generic-api-key` rule, which blocked every request made with such a model.
 * The input is not mutated.
 */
export function withoutGeneratedFields(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const { prompt_cache_key: _promptCacheKey, ...rest } = payload as Record<string, unknown>;
  return rest;
}
