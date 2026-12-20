import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveReviewerModelSpec } from "../model-list.ts";
import type { MemoryConfig } from "./config.ts";
import { abortable, candidateTextForScan, combinedSignal, confirmAction, describeProposal, type Access } from "./operations.ts";
import { cleanText, keywords, normalizeContent, observation, validateCandidate, type Candidate, type Source } from "./records.ts";
import { hasRecallPart } from "./retrieval.ts";
import type { LearningProgress, Plan } from "./store.ts";

const MAX_CONTEXT_BYTES = 16_000;

export type SessionMessage = { id: string; type: string; targetId?: string; replacement?: { content: unknown } | null; message?: { role: string; content?: unknown; stopReason?: string; toolName?: string; isError?: boolean } };

function textOf(content: unknown): string {
  if (typeof content === "string") return hasRecallPart(content.trim()) ? "" : content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => block?.type === "text" && typeof block.text === "string" && !hasRecallPart(block.text.trim()) ? [block.text] : []).join("\n").trim();
}

type Evidence = { role: string; text: string };
export type LearningWindow = { messages: Evidence[]; lastMessage: string };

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

function sessionEvidence(entry: SessionMessage): Evidence | undefined {
  const { type, message } = entry;
  if (type !== "message" || !message || message.stopReason === "aborted" || message.stopReason === "error") return;
  if (message.role === "toolResult" && message.toolName === "bash") {
    // Never use file reads, memory tool results, arbitrary tools or entire
    // shell output. Select only short diagnostic lines from modest outputs.
    const raw = textOf(message.content);
    if (Buffer.byteLength(raw) > 24_000) return;
    const diagnostic = raw.split("\n").filter(line => Buffer.byteLength(line) <= 260 &&
      /^\s*(?:Error:|(?:FAIL|PASS)\b|(?:tests?|suites?)\s*[:=]|(?:npm|node|java|gradle|maven)\s+v?\d)/i.test(line)).slice(0, 4);
    return diagnostic.length ? { role: "tool evidence (shell excerpt)", text: diagnostic.join("\n") } : undefined;
  }
  if (message.role !== "user" && message.role !== "assistant") return;
  const text = textOf(message.content);
  if (!text) return;
  if (Buffer.byteLength(text) <= MAX_CONTEXT_BYTES - 256) return { role: message.role, text };
  // Long individual conversational entries are sampled by complete lines,
  // never at a byte boundary that could cut a credential out of the scan.
  const lines: string[] = [];
  let bytes = 0;
  for (const line of text.split("\n")) {
    const size = Buffer.byteLength(line) + 1;
    if (size > 1_000) continue;
    if (bytes + size > 1_500) break;
    lines.push(line);
    bytes += size;
  }
  if (lines.join("\n").trim()) return { role: `${message.role} (excerpt)`, text: lines.join("\n").trim() };
}

// A watermark represents a completed prefix of the current branch, not the
// number of messages in a session. Forks use the closest completed ancestor.
export function* learningWindows(entries: readonly SessionMessage[], watermarks: ReadonlySet<string> = new Set()): Generator<LearningWindow> {
  entries = applyEvidenceEdits(entries);
  const start = entries.findLastIndex(entry => watermarks.has(entry.id)) + 1;
  let messages: Evidence[] = [];
  let bytes = 0;
  let lastMessage = "";
  for (let i = start; i < entries.length; i++) {
    const evidence = sessionEvidence(entries[i]);
    if (!evidence) continue;
    const size = Buffer.byteLength(JSON.stringify(evidence)) + 1;
    if (size > MAX_CONTEXT_BYTES) continue;
    if (messages.length >= 16 || bytes + size > MAX_CONTEXT_BYTES) {
      yield { messages, lastMessage };
      messages = [];
      bytes = 0;
    }
    messages.push(evidence);
    bytes += size;
    lastMessage = entries[i].id;
  }
  if (messages.length) yield { messages, lastMessage };
}

export function topicalWindow(entries: readonly SessionMessage[], topic: string): LearningWindow | undefined {
  const terms = new Set(keywords(topic));
  let best: LearningWindow | undefined;
  let score = 0;
  for (const window of learningWindows(entries)) {
    const matching = new Set(window.messages.flatMap(message => message.text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter(word => terms.has(word)));
    if (!best || matching.size >= score) { best = window; score = matching.size; }
  }
  return best;
}

export function extractionContext(entries: readonly SessionMessage[]): { messages: { role: string; text: string }[]; lastMessage?: string } {
  entries = applyEvidenceEdits(entries);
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
      if (typeof candidate.key !== "string" || (typeof candidate.category !== "string" && typeof candidate.type !== "string") || "expiresAt" in candidate) throw new Error();
      if (candidate.type !== undefined && (typeof candidate.title !== "string" || typeof candidate.summary !== "string" ||
          (typeof candidate.details !== "string" && typeof candidate.content !== "string"))) throw new Error();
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
      const content = JSON.stringify([normalizeContent(candidate.content), observation(candidate)]);
      if (contentByKey.has(candidate.key) && contentByKey.get(candidate.key) !== content) conflicted.add(candidate.key);
      contentByKey.set(candidate.key, content);
    }
    const seen = new Set<string>();
    return candidates.filter(candidate => {
      const content = JSON.stringify([normalizeContent(candidate.content), observation(candidate)]);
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
  return extractWindow(ctx, access, config, prompt, { messages, lastMessage: lastMessage! }, topic, automatic);
}

export async function extractWindow(ctx: ExtensionContext, access: Access, config: MemoryConfig,
  prompt: string, window: LearningWindow, topic: string, automatic = false): Promise<{ candidates: Candidate[]; message: string }> {
  const { messages, lastMessage } = window;
  const focus = topic ? cleanText(topic, 512) : "";
  const signal = combinedSignal(access.signal, AbortSignal.timeout(config.learner.timeoutMs));
  await access.scan([focus, ...messages.map(message => message.text)].join("\n\n"), signal);
  if (!access.enabled().config.autoCapture && automatic) return { candidates: [], message: lastMessage };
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

type ReviewItem = { candidate: Candidate; plan: Plan; selected: boolean; evidence?: string };

export function describeReviewedMemory({ candidate, plan, evidence }: ReviewItem): string {
  return describeProposal(candidate, plan) + (evidence ? `\n\nSupporting Git index path: ${evidence}` : "");
}

type ReviewUI = Pick<ExtensionContext["ui"], "select" | "editor">;

export async function reviewMemories(access: Access, candidates: ProposedMemory[], ui?: ReviewUI, preview?: ReviewItem[]): Promise<ReviewItem[]> {
  const items: ReviewItem[] = preview ?? [];
  // Validate candidates for display too: do not surface a found secret in a
  // local notification, RPC UI or a preview emitted by noninteractive mode.
  if (!preview) for (const { evidence, ...candidate } of candidates) {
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
          const candidate = validateCandidate({ content }, item.candidate);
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

export async function saveLearned(access: Access, entries: ReviewItem[], source: Source, progress?: LearningProgress): Promise<number> {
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
  const count = selected.length || progress ? store.saveBatch(selected, source, current.config.maxMemoriesPerProject, progress) : 0;
  if (count > 0) access.observationWritten?.();
  return count;
}

export async function learnFromSession(ctx: ExtensionContext, access: Access, prompt: string, arg: string, tell: (text: string) => void) {
  const { store } = access.enabled();
  const session = ctx.sessionManager.getSessionId();
  const branch = ctx.sessionManager.getBranch();
  const all = arg === "--all";
  if (!all && arg.startsWith("--")) throw new Error("Usage: /memory learn [topic|--all]");
  const topic = all || !arg ? "" : cleanText(arg, 512);
  const topical = topic ? topicalWindow(branch, topic) : undefined;
  const windows = topic ? (topical ? [topical] : [])[Symbol.iterator]() :
    learningWindows(branch, all ? undefined : store.learningWatermarks(session));
  let current = windows.next();
  if (current.done) return tell(topic ? "No eligible session activity for learning." : "No new eligible session activity to learn from.");

  const maxBatches = all ? 8 : 1;
  for (let batch = 0; batch < maxBatches && !current.done; batch++) {
    const { config } = access.enabled();
    const result = await extractWindow(ctx, access, config, prompt, current.value, topic);
    const source = { type: "learn", session, message: result.message } as const;
    const progress = topic ? undefined : { session, entry: result.message };
    const items = await reviewMemories(access, result.candidates, undefined);
    const pending = items.filter(item => item.plan.kind !== "duplicate").length;
    if (!pending) {
      // A noninteractive preview must not record a completed batch.
      if (ctx.hasUI) access.enabled().store.finishLearning(progress);
      tell(items.length ? `All ${items.length} proposed observations are already remembered.` : "No durable project memories found.");
    } else if (!ctx.hasUI) {
      tell(`Proposed memories (preview only, none saved):\n${items.map(describeReviewedMemory).join("\n\n")}`);
    } else {
      // Pass the scanned/planned preview into the same review flow to ensure
      // the duplicate/update decisions presented are those checked at commit.
      const approved = await reviewMemories(access, result.candidates, ctx.ui, items);
      if (!approved.length) return tell("No memories approved; nothing saved. Learning progress was not advanced.");
      const incomplete = approved.length < pending;
      const saved = await saveLearned(access, approved, source, incomplete ? undefined : progress);
      tell(`Saved ${saved} approved ${saved === 1 ? "memory" : "memories"}.${incomplete ? " Unreviewed proposals remain; learning progress was not advanced." : ""}`);
      if (incomplete) return;
    }
    current = windows.next();
  }
  if (!current.done) tell("More session activity is available. Run /memory learn again to continue from the last completed batch.");
}
