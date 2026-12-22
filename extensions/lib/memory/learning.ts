import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveReviewerModelSpec } from "../model-list.ts";
import type { MemoryConfig } from "./config.ts";
import { abortable, type Access } from "./operations.ts";
import { normalizeContent, observation, validateCandidate, type Candidate } from "./records.ts";
import { hasRecallPart } from "./retrieval.ts";

const MAX_CONTEXT_BYTES = 16_000;

export type SessionMessage = { id: string; type: string; targetId?: string; replacement?: { content: unknown } | null; message?: { role: string; timestamp?: number; content?: unknown; stopReason?: string; toolName?: string; isError?: boolean } };

function textOf(content: unknown): string {
  if (typeof content === "string") return hasRecallPart(content.trim()) ? "" : content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => block?.type === "text" && typeof block.text === "string" && !hasRecallPart(block.text.trim()) ? [block.text] : []).join("\n").trim();
}

export function applyEvidenceEdits(entries: readonly SessionMessage[]): SessionMessage[] {
  const edits = new Map<string, { content: unknown } | null>();
  for (const entry of entries) if (entry.type === "context_edit" && entry.targetId && entry.replacement !== undefined) {
    edits.set(entry.targetId, entry.replacement);
  }
  // Retain IDs of omitted messages for cursor ancestry, but do not expose
  // content hidden by FreeHand (or another native context editor).
  return entries.map(entry => {
    const edit = edits.get(entry.id);
    if (edit === undefined || !entry.message) return entry;
    return { ...entry, message: edit === null ? undefined : { ...entry.message, content: edit.content } };
  });
}

export function extractionContext(entries: readonly SessionMessage[]): { messages: { role: string; text: string }[]; lastMessage?: string } {
  entries = applyEvidenceEdits(entries);
  const evidence = entries.flatMap(({ id, type, message }, index) => {
    if (type !== "message" || !message || (message.role !== "user" && message.role !== "assistant") ||
        message.stopReason === "aborted" || message.stopReason === "error") return [];
    let text = textOf(message.content);
    if (Buffer.byteLength(JSON.stringify(text)) > 7_500) {
      // Keep complete lines; cutting arbitrarily could hide part of a secret
      // from the scanner. Prefer the leading user and trailing assistant lines.
      const lines = text.split("\n");
      const excerpt: string[] = [];
      let bytes = 0;
      if (message.role === "assistant") lines.reverse();
      for (const line of lines) {
        const size = Buffer.byteLength(JSON.stringify(line));
        if (size > 1_000) continue;
        if (bytes + size > 1_800) break;
        excerpt.push(line);
        bytes += size;
      }
      text = (message.role === "assistant" ? excerpt.reverse() : excerpt).join("\n").trim();
    }
    return text ? [{ id, index, message: { role: message.role, text } }] : [];
  });
  const user = evidence.find(entry => entry.message.role === "user");
  const final = evidence.findLast(entry => entry.message.role === "assistant");
  const selected = [user, final].flatMap(entry => entry ? [entry] : []);
  let bytes = selected.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry.message)) + 1, 2);
  for (let i = evidence.length - 1; i >= 0 && selected.length < 16; i--) {
    const entry = evidence[i];
    if (entry === user || entry === final) continue;
    const size = Buffer.byteLength(JSON.stringify(entry.message)) + 1;
    if (bytes + size > MAX_CONTEXT_BYTES) continue;
    selected.push(entry);
    bytes += size;
  }
  selected.sort((a, b) => a.index - b.index);
  return { messages: selected.map(entry => entry.message), lastMessage: selected.at(-1)?.id };
}

export type ProposedMemory = Candidate & { evidence?: string };

export function learnerArray(text: string, limit: number): unknown[] {
  if (Buffer.byteLength(text) > 48_000) throw new Error("Memory learner returned too much data.");
  const value = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1");
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.length > limit) throw new Error("Invalid memory learner response.");
  return parsed;
}

export function validateExtraction(text: string, limit: number, citations?: ReadonlySet<string> | ReadonlyMap<string, number>): ProposedMemory[] {
  try {
    const candidates = learnerArray(text, limit).map((item): ProposedMemory => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error();
      const { evidence, ...candidate } = item as Record<string, unknown>;
      if (typeof candidate.key !== "string" || (typeof candidate.category !== "string" && typeof candidate.type !== "string") || "expiresAt" in candidate) throw new Error();
      if (candidate.type !== undefined && (typeof candidate.title !== "string" || typeof candidate.summary !== "string" ||
          (typeof candidate.details !== "string" && typeof candidate.content !== "string"))) throw new Error();
      if (citations) {
        if (typeof evidence !== "string" || !citations.has(evidence)) throw new Error();
        return { ...validateCandidate(candidate), evidence };
      }
      if (Object.hasOwn(item, "evidence")) throw new Error();
      return validateCandidate(candidate);
    });
    // If the model gave conflicting values the same key, neither has a clear
    // claim to be authoritative. Do not select one based on array order.
    const contentByKey = new Map<string, string>();
    const conflicted = new Set<string>();
    for (const candidate of candidates) {
      const content = JSON.stringify([normalizeContent(candidate.content), observation(candidate)]);
      if (contentByKey.has(candidate.key) && contentByKey.get(candidate.key) !== content) conflicted.add(candidate.key);
      contentByKey.set(candidate.key, content);
    }
    const newest = new Map<string, ProposedMemory>();
    const rank = (candidate: ProposedMemory) => citations && "get" in citations ? citations.get(candidate.evidence!) ?? 0 : 0;
    for (const candidate of candidates) {
      if (conflicted.has(candidate.key)) continue;
      const previous = newest.get(candidate.key);
      if (!previous || rank(candidate) > rank(previous)) newest.set(candidate.key, candidate);
    }
    return [...newest.values()];
  } catch { throw new Error("Memory learner returned invalid candidate JSON; nothing was saved."); }
}

export async function requestLearner(ctx: ExtensionContext, access: Access, config: MemoryConfig,
  systemPrompt: string, input: unknown, signal: AbortSignal): Promise<string> {
  let model = ctx.model;
  if (config.learner.model) {
    const resolved = resolveReviewerModelSpec(config.learner.model, ctx.modelRegistry.getAvailable(), ctx.modelRegistry.getAll());
    if (!resolved.ok) throw new Error(resolved.error);
    model = ctx.modelRegistry.find(resolved.provider, resolved.id);
  }
  if (!model) throw new Error("No memory learner model is available. Select a Pi model or configure memory.learner.model.");
  let result;
  try {
    const selected = model;
    result = await abortable(signal, () => ctx.modelRegistry.streamSimple(selected, {
      systemPrompt,
      messages: [{ role: "user", timestamp: Date.now(), content: JSON.stringify(input) }],
    }, {
      signal,
      maxTokens: 3_000,
      reasoning: config.learner.thinking === "off" ? undefined : config.learner.thinking,
      sessionId: ctx.sessionManager.getSessionId(),
    }).result());
    signal.throwIfAborted();
  } catch {
    if (access.signal.aborted) throw new Error("Memory learning cancelled.");
    if (signal.aborted) throw new Error(`Memory learner timed out after ${config.learner.timeoutMs} ms. Increase memory.learner.timeoutMs or try a faster model.`);
    // Raw provider errors may contain request text or credentials.
    throw new Error("Memory learner request failed before a response completed. Check the learner model and provider connection, then retry.");
  }
  if (result.usage) {
    try {
      access.appendUsage?.({ kind: "memory-learner", provider: result.provider || model.provider,
        model: result.model || model.id, usage: result.usage });
    } catch { /* Accounting must not invalidate a completed learner request. */ }
  }
  switch (result.stopReason) {
    case "stop": break;
    case "error": throw new Error("Memory learner stopped because the model provider reported an error. Verify that an ordinary prompt works with the same model.");
    case "aborted": throw new Error("Memory learner request was cancelled.");
    case "length": throw new Error("Memory learner reached the model's output limit. Try lowering memory.learner.maxFactsPerRun or setting memory.learner.thinking to off.");
    case "toolUse": throw new Error("Memory learner requested a tool, but learning does not expose tools. Try a different learner model.");
    case "deferred": throw new Error("Memory learner request was deferred by the model provider. Try again or select a different learner model.");
    default: throw new Error("Memory learner response ended before the model finished. Try again.");
  }
  return textOf(result.content);
}
