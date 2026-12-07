/**
 * FreeHand-like mode for Pi.
 *
 * Makes Pi behave like the FreeHand harness (https://github.com/microsoft/FreeHand):
 *   - a tiny, purely descriptive system prompt with no rules,
 *   - a single `bash` tool (the model sets each command's `timeout` itself),
 *   - no automatic compaction (see .pi/settings.json),
 *   - a per-turn "meter" note the model sees (context tokens, cost, elapsed),
 *   - a `context` tool that lets the model prune its own history.
 *
 * Toggle the mode at runtime with `/freehand` (or `/freehand on|off|status`).
 * The toggle is per-session and in memory: a new session starts enabled.
 *
 * Load automatically from .pi/extensions/ (project-local) or with:
 *   pi -e .pi/extensions/freehand-like.ts
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// FreeHand's model-facing prompt: describe the loop, decide nothing else.
const PROMPT = `You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.

Tools: bash (run shell commands; set each command's timeout yourself, in seconds) and context (inspect or prune your conversation history).

After each turn the framework appends a line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.`;

const CONTEXT_TOOL = "context";

// Context edits queued by the `context` tool, applied at the end of the turn.
type ContextEdit = { targetId: string; replacement: string | null };

function preview(entry: unknown): string {
  const e = entry as Record<string, unknown>;
  // Pi wraps model messages in a session entry ({ type: "message", message });
  // custom entries keep their payload at the top level.
  const msg = (e?.message ?? e) as Record<string, unknown>;
  const role = String(msg?.role ?? e?.customType ?? e?.type ?? "?");
  let content = msg?.content ?? e?.content;
  if (content === undefined && typeof e?.summary === "string") content = e.summary;
  if (content === undefined && e?.data !== undefined) content = JSON.stringify(e.data);
  let text: string;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((p) => {
        const part = p as Record<string, unknown>;
        if (typeof part?.text === "string") return part.text;
        if (part?.type === "image") return "[image]";
        return JSON.stringify(p);
      })
      .join(" ");
  } else if (content !== undefined && content !== null) {
    text = JSON.stringify(content);
  } else {
    text = JSON.stringify(msg ?? {});
  }
  return `${role}\t${text.replace(/\s+/g, " ").slice(0, 140)}`;
}

export default function (pi: ExtensionAPI) {
  const edits: ContextEdit[] = [];
  let lastMeter: string | null = null;
  let startedAt = Date.now();
  let enabled = true;

  // Tools cannot be unregistered, so the documented way to withdraw one is to
  // re-register it with `hidden` exposure; `direct` brings it back.
  function registerContextTool(exposure: "direct" | "hidden") {
    pi.registerTool({
      name: CONTEXT_TOOL,
      label: "Manage context",
      description:
        "Inspect or prune this conversation's history. Use action=list to see entry ids and short previews. " +
        "Use action=edit with a list of {id, replacement?}: a null (or omitted) replacement removes that entry " +
        "from future context, a string replaces its text. Edits apply from the next turn onward.",
      exposure,
      parameters: Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("edit")]),
        entries: Type.Optional(
          Type.Array(
            Type.Object({
              id: Type.String(),
              replacement: Type.Optional(Type.String()),
            }),
          ),
        ),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        if (params.action === "list") {
          const lines = ctx.sessionManager.getEntries().map((e) => {
            const id = (e as { id?: string }).id ?? "?";
            return `${id}\t${preview(e)}`;
          });
          return {
            content: [{ type: "text", text: lines.join("\n") || "(no entries)" }],
            details: {},
          };
        }
        const count = params.entries?.length ?? 0;
        for (const e of params.entries ?? []) {
          edits.push({ targetId: e.id, replacement: e.replacement ?? null });
        }
        return {
          content: [
            {
              type: "text",
              text: `Queued ${count} context edit(s); they apply from the next turn.`,
            },
          ],
          details: {},
        };
      },
    });
  }

  function setEnabled(next: boolean) {
    if (next === enabled) return;
    enabled = next;
    registerContextTool(enabled ? "direct" : "hidden");
    if (enabled) {
      // Registering a direct tool activates it, but keep the active set explicit
      // in case the session had narrowed it earlier.
      const active = pi.getActiveTools();
      if (!active.includes(CONTEXT_TOOL)) {
        pi.setActiveTools([...active, CONTEXT_TOOL]);
      }
      startedAt = Date.now();
      return;
    }
    pi.setActiveTools(pi.getActiveTools().filter((name) => name !== CONTEXT_TOOL));
    // Drop work queued under the old mode so it cannot resurface later.
    edits.length = 0;
    lastMeter = null;
  }

  registerContextTool("direct");

  pi.registerCommand("freehand", {
    description: "Enable or disable FreeHand mode",
    getArgumentCompletions: (prefix) => {
      const matches = ["on", "off", "status"].filter((o) => o.startsWith(prefix));
      return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "" || arg === "toggle") {
        setEnabled(!enabled);
      } else if (arg === "on" || arg === "enable") {
        setEnabled(true);
      } else if (arg === "off" || arg === "disable") {
        setEnabled(false);
      } else if (arg !== "status") {
        ctx.ui.notify(`Unknown argument "${arg}". Use /freehand [on|off|status].`, "warning");
        return;
      }
      ctx.ui.notify(`FreeHand mode ${enabled ? "on" : "off"}.`, "info");
    },
  });

  // 1. Replace the whole system prompt with the minimal descriptive one.
  pi.on("before_agent_start", (event) => {
    if (!enabled) return;
    event.systemPromptOptions.forceSystemPrompt = PROMPT;
  });

  // 2. At the end of each turn: apply queued context edits, then remember the meter.
  pi.on("turn_end", (event, ctx) => {
    if (!enabled) return undefined;

    const entries = [...event.entries];
    for (const e of edits.splice(0)) {
      entries.push({
        type: "context_edit",
        targetId: e.targetId,
        // The API takes a content wrapper, not a bare string; null omits the entry.
        replacement: e.replacement === null ? null : { content: e.replacement },
      });
    }

    const usage = (event.message as {
      usage?: { input?: number; output?: number; cost?: { total?: number } };
    })?.usage;
    const contextTokens = ctx.getContextUsage()?.tokens;
    const elapsedMin = (Date.now() - startedAt) / 60000;
    lastMeter =
      `[harness] turn ${event.turnIndex + 1} | context ${contextTokens ?? "?"} tokens` +
      (usage?.input != null ? ` | in ${usage.input} out ${usage.output ?? "?"}` : "") +
      (usage?.cost?.total != null ? ` | $${usage.cost.total.toFixed(2)}` : "") +
      ` | ${elapsedMin.toFixed(1)} min elapsed`;

    // Only return a proposal when context edits were added; the meter is
    // delivered through the `context` event below, not as a session entry.
    return entries.length > event.entries.length ? { entries } : undefined;
  });

  // 3. The meter enters the model's context as a note on the next request. This is
  //    done through the `context` event (request-only, not persisted) so the stored
  //    session still ends on the assistant's reply and print mode keeps working.
  pi.on("context", (event) => {
    if (!enabled || !lastMeter) return undefined;
    const meter = lastMeter;
    lastMeter = null;
    return {
      messages: [
        ...event.messages,
        { role: "user", content: [{ type: "text", text: meter }], timestamp: Date.now() },
      ],
    };
  });

  // Reset the clock when a run starts so elapsed time is per-run.
  pi.on("agent_start", () => {
    startedAt = Date.now();
  });
}
