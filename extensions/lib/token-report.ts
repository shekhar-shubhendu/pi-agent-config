import type { Usage } from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasRecallPart } from "./memory/retrieval.ts";

type TokenUsage = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite"> & { cost?: { total?: number } | number | null };
function costOf(usage: TokenUsage) {
  const value = typeof usage.cost === "number" ? usage.cost : usage.cost?.total;
  // Pi also uses zero for models with no configured pricing.
  return value && Number.isFinite(value) && value > 0 ? value : undefined;
}
// Missing = no records; null = at least one unpriced request.
type Totals = TokenUsage & { cost?: number | null };
const emptyUsage = (): Totals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
function addUsage(total: Totals, usage?: TokenUsage) {
  if (!usage) return;
  const cost = costOf(usage);
  total.cost = cost === undefined || total.cost === null ? null : (total.cost ?? 0) + cost;
  total.input += usage.input ?? 0;
  total.output += usage.output ?? 0;
  total.cacheRead += usage.cacheRead ?? 0;
  total.cacheWrite += usage.cacheWrite ?? 0;
}

const labels = {
  system: "Base system prompt", skills: "Skill catalog", mcp: "MCP server listing",
  tools: "Tool definitions", mcpTools: "  of which MCP tools", recall: "Memory recall",
  recent: "Memory recent", user: "Latest user text", history: "Conversation", results: "Tool results",
} as const;
type Bucket = keyof typeof labels;
type InputSize = { bytes: Record<Bucket, number>; images: number };
const buckets = Object.keys(labels) as Bucket[];
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

function measureInput(messages: ContextWithSystemEvent["messages"], systemPrompt: string, pi: ExtensionAPI): InputSize {
  const size: InputSize = {
    bytes: { system: 0, skills: 0, mcp: 0, tools: 0, mcpTools: 0, recall: 0, recent: 0, user: 0, history: 0, results: 0 },
    images: 0,
  };
  const add = (bucket: Bucket, text: string) => { size.bytes[bucket] += bytes(text); };
  // Pi projects a forced system prompt (e.g. FreeHand) after the context hook.
  // Its effective rendered prompt already includes named sections; do not sum transcript updates.
  add("system", systemPrompt.replace(/<(skills|available_skills|mcp_servers)>[\s\S]*?<\/\1>/g, (section, tag) => {
    add(tag === "mcp_servers" ? "mcp" : "skills", section);
    return "";
  }));
  const lastUser = messages.findLastIndex(message => message.role === "user");
  for (const [index, msg] of messages.entries()) {
    if (msg.role === "bashExecution") {
      if (!msg.excludeFromContext) add("results", `${msg.command}\n${msg.output}`);
      continue;
    }
    if (msg.role === "branchSummary" || msg.role === "compactionSummary") {
      add("history", msg.summary);
      continue;
    }
    if (msg.role === "system" || !("content" in msg)) continue;
    const user = index === lastUser;
    const bucket = msg.role === "toolResult" ? "results" : user ? "user" : "history";
    if (typeof msg.content === "string") {
      add(bucket, msg.content);
    } else {
      let leading = user;
      for (const part of msg.content) {
        if (leading && part.type === "text" && hasRecallPart(part.text)) {
          add(part.text.startsWith("<project_memory_recent>") ? "recent" : "recall", part.text);
          continue;
        }
        leading = false;
        switch (part.type) {
          case "text": add(bucket, part.text); break;
          case "thinking": add(bucket, part.thinking); break;
          case "toolCall": add("history", JSON.stringify({ name: part.name, arguments: part.arguments })); break;
          case "image": size.images++; break;
        }
      }
    }
  }
  const active = new Set(pi.getActiveTools());
  for (const { name, description, parameters, namespace } of pi.getAllTools()) {
    if (!active.has(name)) continue;
    const count = bytes(JSON.stringify({ name, description, parameters }));
    size.bytes.tools += count;
    if (name.startsWith("mcp__") || namespace?.name.startsWith("mcp__")) size.bytes.mcpTools += count;
  }
  return size;
}

const number = new Intl.NumberFormat("en-US");
const n = (value: number) => number.format(value);
function formatUsage(label: string, usage: TokenUsage) {
  const input = usage.input + usage.cacheRead + usage.cacheWrite;
  const cost = costOf(usage);
  return `${label}: input ${n(input)} · output ${n(usage.output)} · total ${n(input + usage.output)} · ${cost ? `~$${cost.toFixed(4)}` : "cost unknown"}\n` +
    `  ${n(usage.input)} other input · ${n(usage.cacheRead)} cache read · ${n(usage.cacheWrite)} cache write`;
}

export function registerTokenReport(pi: ExtensionAPI): void {
  type Sample = InputSize | "failed";
  let pending: Sample | undefined;
  let last: { entryId: string; sample?: Sample } | undefined;
  pi.on("session_start", () => { last = pending = undefined; });
  pi.on("agent_start", () => { pending = undefined; });
  pi.on("agent_end", () => { pending = undefined; });
  pi.on("context_with_system", ({ messages }, ctx) => {
    try { pending = measureInput(messages, ctx.getSystemPrompt(), pi); }
    catch { pending = "failed"; } // Report the failure locally, without logging request content.
  });
  pi.on("turn_end", ({ message, messageEntryId }) => {
    if (message.role === "assistant" && message.usage && message.stopReason !== "aborted" && message.stopReason !== "error") {
      last = { entryId: messageEntryId, sample: pending };
    }
    pending = undefined;
  });
  pi.registerCommand("tokens", {
    description: "Show last-request tokens, estimated input breakdown, and session totals",
    handler: async (args, ctx) => {
      if (args.trim()) { ctx.ui.notify("Usage: /tokens", "info"); return; }
      const session = emptyUsage();
      const advisor = emptyUsage(), learner = emptyUsage(), reviews = emptyUsage();
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") addUsage(session, entry.usage);
        if (entry.type === "usage" && entry.kind === "advisor") addUsage(advisor, entry.usage);
        if (entry.type === "usage" && entry.kind === "memory-learner") addUsage(learner, entry.usage);
        // Count only delivered review messages, never the tool's duplicate details.
        if (entry.type === "custom_message" && entry.customType === "reviewer-result") {
          const details = entry.details as { result?: { usage?: TokenUsage } } | undefined;
          addUsage(reviews, details?.result?.usage);
        }
        if (entry.type !== "message") continue;
        const { message } = entry;
        if (message.role !== "assistant" && message.role !== "toolResult") continue;
        addUsage(session, message.usage);
      }
      const entry = ctx.sessionManager.getBranch().findLast(entry => entry.type === "message" &&
        entry.message.role === "assistant" && entry.message.usage &&
        entry.message.stopReason !== "aborted" && entry.message.stopReason !== "error");
      const usage = entry?.type === "message" && entry.message.role === "assistant" ? entry.message.usage : undefined;
      const size = last && entry?.id === last.entryId ? last.sample : undefined;
      const context = ctx.getContextUsage();
      const rows = [usage ? formatUsage("Last request (provider)", usage) : "No completed request with usage yet.",
        formatUsage("Session (recorded)", session),
        ...(advisor.cost !== undefined ? [formatUsage("Advisor (included)", advisor)] : []),
        ...(learner.cost !== undefined ? [formatUsage("Memory learner (included)", learner)] : []),
        ...(reviews.cost !== undefined ? [formatUsage("Reviewer (separate)", reviews)] : []),
        "Session includes recorded messages, summaries and usage entries. Routing decision costs are unknown and excluded.",
        `Current context: ${context?.tokens == null ? "unknown" : n(context.tokens)}${context?.contextWindow ? ` / ${n(context.contextWindow)}` : ""}`];
      if (size === "failed") {
        rows.push("Input breakdown unavailable: could not measure this request.");
      } else if (size) {
        rows.push("", "Last input breakdown (Pi estimates, ~1 token per 4 bytes):");
        for (const bucket of buckets) {
          const count = size.bytes[bucket];
          rows.push(`${labels[bucket]}: ${n(count)} B (~${n(Math.ceil(count / 4))} tokens)`);
        }
        if (size.images) rows.push(`${n(size.images)} image attachment(s): image tokens not estimated.`);
        rows.push("Provider formatting and tokenization differ; estimates need not add up to reported input.");
      } else {
        rows.push("Input breakdown unavailable: no saved measurement for this request.");
      }
      ctx.ui.notify(rows.join("\n"), "info");
    },
  });
}
