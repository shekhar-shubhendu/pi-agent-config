import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveReviewerModelSpec } from "../model-list.ts";
import type { MemoryConfig } from "./config.ts";
import { abortable, candidateTextForScan, combinedSignal, confirmAction, describeProposal, type Access } from "./operations.ts";
import { cleanText, normalizeContent, validateCandidate, type Candidate, type Source } from "./records.ts";
import type { Plan } from "./store.ts";

const MAX_CONTEXT_BYTES = 16_000;

export type SessionMessage = { id: string; type: string; message?: { role: string; content?: unknown; stopReason?: string } };

function textOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n").trim();
}

export function extractionContext(entries: readonly SessionMessage[]): { messages: { role: string; text: string }[]; lastMessage?: string } {
  const messages = [];
  let bytes = 0;
  let lastMessage: string | undefined;
  for (let i = entries.length - 1; i >= 0 && messages.length < 16; i--) {
    const { type, message, id } = entries[i];
    if (type !== "message" || !message || (message.role !== "user" && message.role !== "assistant") ||
        message.stopReason === "aborted" || message.stopReason === "error") continue;
    const text = textOf(message.content);
    if (!text) continue;
    // Skip a very large entry rather than send a partial secret from a cut.
    const size = Buffer.byteLength(JSON.stringify({ role: message.role, text }));
    if (size > MAX_CONTEXT_BYTES) continue;
    if (bytes + size > MAX_CONTEXT_BYTES) break;
    bytes += size;
    lastMessage ??= id;
    messages.push({ role: message.role, text });
  }
  return { messages: messages.reverse(), lastMessage };
}

export type ProposedMemory = Candidate & { evidence?: string };

export function learnerArray(text: string, limit: number): unknown[] {
  if (Buffer.byteLength(text) > 48_000) throw new Error("Memory learner returned too much data.");
  const value = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1");
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.length > limit) throw new Error("Invalid memory learner response.");
  return parsed;
}

export function validateExtraction(text: string, limit: number, evidencePaths?: ReadonlySet<string>): ProposedMemory[] {
  try {
    const candidates = learnerArray(text, limit).map((item): ProposedMemory => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error();
      const { evidence, ...candidate } = item as Record<string, unknown>;
      if (typeof candidate.key !== "string" || typeof candidate.category !== "string" || "expiresAt" in candidate) throw new Error();
      if (evidencePaths) {
        if (typeof evidence !== "string" || !evidencePaths.has(evidence)) throw new Error();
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
      const content = normalizeContent(candidate.content);
      if (contentByKey.has(candidate.key) && contentByKey.get(candidate.key) !== content) conflicted.add(candidate.key);
      contentByKey.set(candidate.key, content);
    }
    const seen = new Set<string>();
    return candidates.filter(candidate => {
      const content = normalizeContent(candidate.content);
      if (conflicted.has(candidate.key) || seen.has(content)) return false;
      seen.add(content);
      return true;
    });
  } catch { throw new Error("Memory learner returned invalid candidate JSON; nothing was saved."); }
}

export async function extractMemories(ctx: ExtensionContext, access: Access, config: MemoryConfig,
  prompt: string, entries: readonly SessionMessage[], topic: string, automatic = false): Promise<{ candidates: Candidate[]; message?: string }> {
  const { messages, lastMessage } = extractionContext(entries);
  if (!messages.some(message => message.role === "user")) return { candidates: [] };
  const focus = topic ? cleanText(topic, 512) : "";
  await access.scan([focus, ...messages.map(message => message.text)].join("\n\n"), access.signal);
  if (!access.enabled().config.autoCapture && automatic) return { candidates: [] };
  const signal = combinedSignal(access.signal, AbortSignal.timeout(config.learner.timeoutMs));
  const response = await requestLearner(ctx, access, config, `${prompt}\nReturn at most ${config.learner.maxFactsPerRun} entries.`,
    { topic: focus, messages }, signal);
  return { candidates: validateExtraction(response, config.learner.maxFactsPerRun), message: lastMessage };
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

type ReviewItem = { candidate: Candidate; plan: Plan; selected: boolean; evidence?: string };

export function describeReviewedMemory({ candidate, plan, evidence }: ReviewItem): string {
  return describeProposal(candidate, plan) + (evidence ? `\n\nSupporting Git index path: ${evidence}` : "");
}

type ReviewUI = Pick<ExtensionContext["ui"], "select" | "editor">;

export async function reviewMemories(access: Access, candidates: ProposedMemory[], ui?: ReviewUI): Promise<ReviewItem[]> {
  const items: ReviewItem[] = [];
  // Validate candidates for display too: do not surface a found secret in a
  // local notification, RPC UI or a preview emitted by noninteractive mode.
  for (const { evidence, ...candidate } of candidates) {
    await access.scan(candidateTextForScan(candidate), access.signal);
    items.push({ candidate, plan: access.enabled().store.plan(candidate), selected: false, evidence });
  }
  if (!ui || !items.length) return items;
  const deadline = combinedSignal(access.signal, AbortSignal.timeout(5 * 60_000));
  const select = (title: string, options: string[]) => abortable(deadline, () => ui.select(title, options, { signal: deadline }));
  try {
    while (true) {
      const rows = items.map(({ candidate, plan, selected, evidence }, i) => `${i + 1}. ${selected ? "[x]" : "[ ]"} ${plan.kind} · ${candidate.category} · ${candidate.key}${evidence ? ` [${evidence}]` : ""} — ${candidate.content.replace(/\s+/g, " ").slice(0, 100)}`);
      const actions = ["Select all non-duplicates", "Deselect all", "Approve selected", "Cancel"];
      const choice = await select("Review project memories (open an entry to see details)", [...rows, ...actions]);
      if (!choice || choice === actions[3]) return [];
      if (choice === actions[0] || choice === actions[1]) {
        for (const item of items) item.selected = choice === actions[0] && item.plan.kind !== "duplicate";
        continue;
      }
      if (choice === actions[2]) {
        const selected = items.filter(item => item.selected);
        if (!selected.length) return [];
        if (access.enabled().config.confirmLearning && !await confirmAction(access.confirm, "Save selected memories?",
          selected.map(({ candidate, plan }) => `${plan.kind}: ${candidate.key} — ${candidate.content.replace(/\s+/g, " ").slice(0, 100)}`).join("\n"), deadline)) return [];
        // Always show conflicts for specific approval, even with the optional
        // batch confirmation off or when the user used Select All.
        const approved: ReviewItem[] = [];
        for (const item of selected) {
          if (item.plan.kind !== "update") { approved.push(item); continue; }
          const answer = await select(describeReviewedMemory(item), ["Approve update", "Skip update", "Cancel entire review"]);
          if (!answer || answer === "Cancel entire review") return [];
          if (answer === "Approve update") approved.push(item);
        }
        return deadline.aborted ? [] : approved;
      }
      const item = items[rows.indexOf(choice)];
      if (!item) return [];
      const edit = "Edit proposed content";
      const toggle = item.selected ? "Deselect" : "Select";
      const action = await select(describeReviewedMemory(item), [
        ...(item.plan.kind === "duplicate" ? [] : [toggle]), edit, "Back",
      ]);
      if (action === toggle && item.plan.kind !== "duplicate") item.selected = !item.selected;
      if (action === edit) {
        // editor does not accept a deadline; this review still expires and the
        // returned text cannot approve anything once it has expired.
        const content = await ui.editor(`Edit ${item.candidate.key}`, item.candidate.content);
        deadline.throwIfAborted();
        if (content !== undefined) {
          const contentBeforeEdit = item.candidate.content;
          const candidate = validateCandidate({ ...item.candidate, content });
          await access.scan(candidateTextForScan(candidate), deadline);
          item.candidate = candidate;
          if (candidate.content !== contentBeforeEdit) item.evidence = undefined;
          item.plan = access.enabled().store.plan(candidate);
          item.selected = false;
        }
      }
    }
  } catch (error) {
    if (deadline.aborted) return [];
    throw error;
  }
}

export async function saveLearned(access: Access, entries: ReviewItem[], source: Source): Promise<number> {
  const { store, config } = access.enabled();
  const automatic = source.type === "automatic";
  if (automatic && !config.autoCapture) return 0;
  const selected = entries.filter(entry => entry.selected && (automatic ? entry.plan.kind === "new" : entry.plan.kind !== "duplicate"));
  for (const { candidate } of selected) {
    await access.scan(candidateTextForScan(candidate), access.signal);
    if (automatic && !access.enabled().config.autoCapture) return 0;
  }
  access.signal.throwIfAborted();
  const current = access.enabled();
  if (current.store !== store) throw new Error("Project changed since review; retry learning.");
  if (automatic && !current.config.autoCapture) return 0;
  return selected.length ? store.saveBatch(selected, source, current.config.maxMemoriesPerProject) : 0;
}
