/**
 * advisor
 *
 * A pair-programming partner for the main agent. Every turn the doer takes is
 * summarized into a small digest and sent to a second model with its own
 * context. The advisor answers with at most one note — a quiet aside, a
 * concern, or a hard blocker — which is injected inline before the doer's next
 * request. The doer then course-corrects, or says why it won't.
 *
 * The advisor never sees the doer's context, only what the doer did: tool
 * calls, their results, and the assistant's own words. That is what lets it
 * catch what the doer rushed past.
 *
 * Commands:
 *   /advisor                 status and help
 *   /advisor on|off          enable or disable (persisted)
 *   /advisor model [spec]    use another model, or clear to use the session model
 *   /advisor thinking [lvl]  reasoning level for the advisor call, or clear for off
 *   /advisor min <severity>  aside | concern | blocker
 *
 * Settings live under `advisor` in ~/.pi/agent/settings.json.
 */
import { appendFileSync } from "node:fs";
import {
  getMarkdownTheme,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRegistry,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { Box, Markdown } from "@earendil-works/pi-tui";
import {
  AdvisorSessionState,
  buildAdvisorUsageRecord,
  buildAdvisorCompletions,
  buildAdvisorPrompt,
  buildTurnDigest,
  formatAdvisorNote,
  meetsMinSeverity,
  parseAdvisorConfig,
  parseAdvisorResponse,
  loadAdvisorConfigFromFile,
  saveAdvisorConfigToFile,
  shouldForceTurn,
  summarizeToolInput,
  summarizeToolResult,
  type AdvisorConfig,
  type AdvisorSeverity,
  type AdvisorToolUse,
  type ModelCandidateLike,
} from "./lib/advisor.ts";
import { selectModel } from "./lib/model-picker.ts";
import { parseThinkingLevelArg, selectThinkingLevel } from "./lib/thinking.ts";
import { resolveReviewerModelSpec } from "./lib/model-list.ts";
import { formatAdvisorStatusPill } from "./lib/status-ui.ts";
import { defaultSettingsPath, settingWarnings, watchSettings } from "./lib/settings.ts";
import type { ThinkingLevelSetting } from "./lib/thinking.ts";

const STATUS_KEY = "advisor";
const NOTE_CUSTOM_TYPE = "advisor-note";
const MAX_PREVIOUS_NOTES = 5;

/**
 * Set PI_ADVISOR_DEBUG=1 for stderr output, or to a file path to append there
 * (useful in the TUI, where stderr is on the alternate screen).
 */
function debug(message: string): void {
  const target = process.env.PI_ADVISOR_DEBUG;
  if (!target) return;
  const line = `[advisor] ${message}\n`;
  if (target === "1") {
    process.stderr.write(line);
    return;
  }
  try {
    appendFileSync(target, line);
  } catch {
    process.stderr.write(line);
  }
}

function loadConfig(): AdvisorConfig {
  return loadAdvisorConfigFromFile(defaultSettingsPath());
}

function saveConfig(config: AdvisorConfig): { ok: true } | { ok: false; error: string } {
  return saveAdvisorConfigToFile(defaultSettingsPath(), config);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

function toolUsesFromTurn(event: TurnEndEvent): AdvisorToolUse[] {
  if (event.message.role !== "assistant") return [];
  const calls = event.message.content.filter(
    (part): part is { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> } =>
      part.type === "toolCall",
  );
  const results = new Map(event.toolResults.map((result) => [result.toolCallId, result]));
  return calls.map((call) => {
    const result = results.get(call.id);
    return {
      name: call.name,
      summary: summarizeToolInput(call.name, call.arguments),
      isError: result?.isError === true,
      result: summarizeToolResult(result ? extractText(result.content) : "(no result)"),
    };
  });
}

function shortModelLabel(spec: string | undefined): string {
  if (!spec) return "session";
  const slash = spec.indexOf("/");
  return slash === -1 ? spec : spec.slice(slash + 1);
}

interface ResolvedAdvisorModel {
  model: Model<any>;
  label: string;
}

function resolveAdvisorModel(
  ctx: ExtensionContext,
  config: AdvisorConfig,
): ResolvedAdvisorModel | { error: string } {
  if (!config.model) {
    const active = ctx.model;
    if (!active) return { error: "No session model is active." };
    return { model: active, label: `${active.provider}/${active.id}` };
  }
  const resolved = resolveReviewerModelSpec(
    config.model,
    ctx.modelRegistry.getAvailable(),
    ctx.modelRegistry.getAll(),
  );
  if (!resolved.ok) return { error: resolved.error };
  const model = ctx.modelRegistry.find(resolved.provider, resolved.id);
  if (!model) return { error: `Model ${resolved.spec} is not available.` };
  return { model, label: resolved.spec };
}

export default function (pi: ExtensionAPI) {
  let config = loadConfig();
  const state = new AdvisorSessionState();
  let userRequest: string | undefined;
  let lastNote: { severity: AdvisorSeverity; note: string } | undefined;
  let lastError: string | undefined;
  let inFlight = false;
  let previousNotes: string[] = [];
  let latestUiCtx: ExtensionContext | undefined;
  let latestModelRegistry: ModelRegistry | undefined;

  function rememberCtx(ctx: ExtensionContext): void {
    latestModelRegistry = ctx.modelRegistry;
    if (ctx.hasUI) latestUiCtx = ctx;
  }

  function modelCandidates(): ModelCandidateLike[] {
    const registry = latestModelRegistry;
    if (!registry) return [];
    const available = registry.getAvailable();
    const pool = available.length > 0 ? available : registry.getAll();
    return pool.map((m) => ({ provider: m.provider, id: m.id }));
  }

  /**
   * Mirror the reviewer's status handling: prefer a context captured from a
   * real session event, because the context a command handler receives is not
   * always the one the footer is attached to. Re-assert after the handler
   * returns, since Pi redraws the footer once the command completes.
   */
  function refreshStatus(ctx?: ExtensionContext): void {
    if (ctx) rememberCtx(ctx);
    const target = ctx?.hasUI ? ctx : latestUiCtx;
    if (!target?.hasUI) {
      debug("status: no UI context");
      return;
    }
    const text = formatAdvisorStatusPill(
      target.ui.theme,
      config.enabled,
      shortModelLabel(config.model),
      Boolean(lastError),
      config.thinking,
    );
    debug(`status: ${text.replace(/\x1b\[[0-9;]*m/g, "")}`);
    const apply = () => {
      try {
        target.ui.setStatus(STATUS_KEY, text);
      } catch (error) {
        lastError = `Status update failed: ${error instanceof Error ? error.message : String(error)}`;
        debug(lastError);
      }
    };
    apply();
    const deferred = setTimeout(apply, 0);
    deferred.unref?.();
  }

  pi.on("session_start", async (_event, ctx) => {
    config = loadConfig();
    refreshStatus(ctx);
    for (const warning of settingWarnings(["advisor"])) {
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
    }
    // Follow `/advisor` changes made from another Pi window.
    unwatchSettings?.();
    unwatchSettings = watchSettings(({ keys }) => {
      if (!keys.includes("advisor")) return;
      config = loadConfig();
      refreshStatus(ctx);
    });
  });

  pi.on("model_select", async (_event, ctx) => {
    refreshStatus(ctx);
  });

  let unwatchSettings: (() => void) | undefined;

  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType === "user") {
      userRequest = event.prompt;
      state.startRun();
      previousNotes = [];
    }
    refreshStatus(ctx);
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!config.enabled || inFlight) return;
    if (event.outcome !== "completed" || ctx.signal?.aborted) {
      debug(`turn ${event.turnIndex}: skipped (outcome=${event.outcome})`);
      return;
    }
    const turnIndex = state.nextTurn();
    const assistantText = event.message.role === "assistant" ? extractText(event.message.content) : "";
    const hadToolCalls = event.toolResults.length > 0;
    const toolUses = toolUsesFromTurn(event);
    if (!state.shouldReview({ turnIndex, hadToolCalls, assistantTextLength: assistantText.length, toolUses })) {
      state.recordToolUses(toolUses);
      debug(`turn ${event.turnIndex}: skipped (tools=${hadToolCalls}, text=${assistantText.length})`);
      return;
    }

    const resolved = resolveAdvisorModel(ctx, config);
    if ("error" in resolved) {
      state.recordToolUses(toolUses);
      lastError = resolved.error;
      debug(`turn ${event.turnIndex}: model error: ${resolved.error}`);
      refreshStatus();
      return;
    }

    const digest = buildTurnDigest({
      userRequest,
      assistantText,
      toolUses,
      priorToolUses: state.priorToolUses(),
      cwd: ctx.cwd,
    });
    state.recordToolUses(toolUses);
    const { systemPrompt, prompt } = buildAdvisorPrompt({ digest, previousNotes });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;

    inFlight = true;
    let response: AssistantMessage;
    try {
      // streamSimple (not complete) so provider wrappers that decorate
      // stream requests, such as session-scoped headers, still apply.
      response = await ctx.modelRegistry
        .streamSimple(
          resolved.model,
          {
            systemPrompt,
            messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
          },
          {
            signal,
            maxTokens: config.maxTokens,
            reasoning: config.thinking ?? "off",
            sessionId: ctx.sessionManager.getSessionId(),
          },
        )
        .result();
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      debug(`turn ${event.turnIndex}: call failed: ${lastError}`);
      refreshStatus();
      return;
    } finally {
      clearTimeout(timer);
      inFlight = false;
    }

    // The advisor's spend is real even though it is not part of the transcript.
    try {
      const usageRecord = buildAdvisorUsageRecord(
        response,
        { provider: resolved.model.provider, id: resolved.model.id },
        `turn ${event.turnIndex + 1}`,
      );
      if (usageRecord) pi.appendUsage(usageRecord);
    } catch (error) {
      debug(`turn ${event.turnIndex}: cannot record advisor usage: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (response.stopReason === "error" || response.stopReason === "aborted") {
      lastError = response.errorMessage ?? `Advisor stopped: ${response.stopReason}`;
      debug(`turn ${event.turnIndex}: stopped: ${lastError}`);
      refreshStatus();
      return;
    }

    const responseText = extractText(response.content);
    const parsed = parseAdvisorResponse(responseText);
    debug(
      `turn ${event.turnIndex}: model=${resolved.label} stop=${response.stopReason} text=${responseText.length} severity=${parsed?.severity ?? "unparsed"}`,
    );
    if (!responseText.trim()) {
      debug(`turn ${event.turnIndex}: empty response body (${JSON.stringify(response.content).slice(0, 200)})`);
    }
    lastError = undefined;
    if (!parsed || !meetsMinSeverity(parsed.severity, config.minSeverity)) return;
    const formatted = formatAdvisorNote(parsed);
    if (!formatted) return;

    const noteKey = `${parsed.severity}:${parsed.note}`;
    if (lastNote && `${lastNote.severity}:${lastNote.note}` === noteKey) return;

    lastNote = parsed;
    lastError = undefined;
    previousNotes = [...previousNotes, `${parsed.severity}: ${parsed.note}`].slice(-MAX_PREVIOUS_NOTES);
    state.recordNote(turnIndex);

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: NOTE_CUSTOM_TYPE,
          content: formatted,
          display: true,
        },
      ],
      // A note the doer must answer: force one next request. Once the run's
      // budget is spent, later notes ride along passively instead of looping.
      ...(shouldForceTurn(parsed.severity, state.canForceTurn(config.maxNotesPerRun)) ? { continue: true } : {}),
    };
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    unwatchSettings?.();
    unwatchSettings = undefined;
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  function statusText(ctx: ExtensionContext): string {
    const model = config.model ? shortModelLabel(config.model) : `session (${ctx.model ? shortModelLabel(`${ctx.model.provider}/${ctx.model.id}`) : "none"})`;
    const lines = [
      `Advisor: ${config.enabled ? "on" : "off"}`,
      `Model: ${model}`,
      `Thinking: ${config.thinking ?? "off"}`,
      `Min severity: ${config.minSeverity}`,
      `Notes this run: ${state.notesInRun}/${config.maxNotesPerRun}`,
    ];
    if (lastNote) lines.push(`Last note: [${lastNote.severity}] ${lastNote.note}`);
    if (lastError) lines.push(`Last error: ${lastError}`);
    lines.push("");
    lines.push(
      "Commands: /advisor on|off, /advisor model [provider/model|clear], /advisor thinking [level|clear], /advisor min aside|concern|blocker",
    );
    return lines.join("\n");
  }

  pi.registerMessageRenderer(NOTE_CUSTOM_TYPE, (message, { outputPad }, theme) => {
    const content = typeof message.content === "string" ? message.content : "";
    const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Markdown(content, 0, 0, getMarkdownTheme()));
    return box;
  });

  pi.registerCommand("advisor", {
    description: "Pair-programming advisor: on|off, model, thinking, min severity, status",
    getArgumentCompletions: (prefix) => buildAdvisorCompletions(prefix, modelCandidates()),
    handler: async (args, ctx) => {
      latestModelRegistry = ctx.modelRegistry;
      const trimmed = (args ?? "").trim();
      const [first, ...rest] = trimmed.split(/\s+/);
      const remainder = rest.join(" ").trim();

      if (!first || first === "status") {
        ctx.ui.notify(statusText(ctx), "info");
        return;
      }

      if (first === "on" || first === "off") {
        const previous = config;
        config = { ...config, enabled: first === "on" };
        const saved = saveConfig(config);
        if (!saved.ok) {
          config = previous;
          refreshStatus(ctx);
          ctx.ui.notify(saved.error, "warning");
          return;
        }
        refreshStatus(ctx);
        ctx.ui.notify(`Advisor ${config.enabled ? "on" : "off"}.`, "info");
        return;
      }

      if (first === "model") {
        const applyModel = (spec: string | undefined, authConfigured: boolean) => {
          const previous = config;
          config = { ...config, model: spec };
          const saved = saveConfig(config);
          if (!saved.ok) {
            config = previous;
            refreshStatus(ctx);
            ctx.ui.notify(saved.error, "warning");
            return;
          }
          refreshStatus(ctx);
          if (!spec) {
            ctx.ui.notify("Advisor model cleared; the session model is used.", "info");
          } else if (!authConfigured) {
            const provider = spec.split("/")[0];
            ctx.ui.notify(
              `Advisor model set to ${spec} (persisted in settings.json), but authentication is not currently configured for provider "${provider}".`,
              "warning",
            );
          } else {
            ctx.ui.notify(`Advisor model set to ${spec} (persisted in settings.json).`, "info");
          }
        };

        const lower = remainder.toLowerCase();
        if (lower === "clear" || lower === "default" || lower === "reset" || lower === "none") {
          applyModel(undefined, true);
          return;
        }

        if (!remainder) {
          if (!ctx.hasUI) {
            ctx.ui.notify(`Advisor model: ${config.model ?? "(inheriting active session model)"}`, "info");
            return;
          }
          const picked = await selectModel(ctx, { title: "Select advisor model", currentSpec: config.model });
          if (picked.cancelled) return;
          applyModel(picked.spec, picked.authConfigured);
          return;
        }

        const resolved = resolveReviewerModelSpec(
          remainder,
          ctx.modelRegistry.getAvailable(),
          ctx.modelRegistry.getAll(),
        );
        if (resolved.ok) {
          applyModel(resolved.spec, resolved.authConfigured);
          return;
        }
        if (ctx.hasUI) {
          const picked = await selectModel(ctx, {
            title: "Select advisor model",
            currentSpec: config.model,
            initialQuery: remainder,
          });
          if (picked.cancelled) return;
          applyModel(picked.spec, picked.authConfigured);
          return;
        }
        ctx.ui.notify(resolved.error, "error");
        return;
      }

      if (first === "thinking") {
        const applyThinking = (level: ThinkingLevelSetting | undefined) => {
          const previous = config;
          config = { ...config, thinking: level };
          const saved = saveConfig(config);
          if (!saved.ok) {
            config = previous;
            ctx.ui.notify(saved.error, "warning");
            return;
          }
          refreshStatus(ctx);
          ctx.ui.notify(
            level ? `Advisor thinking set to ${level} (persisted in settings.json).` : "Advisor thinking reset to off.",
            "info",
          );
        };
        if (!remainder) {
          if (!ctx.hasUI) {
            ctx.ui.notify(`Advisor thinking: ${config.thinking ?? "off"}`, "info");
            return;
          }
          const picked = await selectThinkingLevel(ctx, {
            title: "Select advisor thinking level",
            current: config.thinking,
            clearLabel: "default (off)",
          });
          if (picked.cancelled) return;
          applyThinking(picked.level);
          return;
        }
        const parsed = parseThinkingLevelArg(remainder);
        if (!parsed.ok) {
          ctx.ui.notify(parsed.error, "warning");
          return;
        }
        applyThinking(parsed.level);
        return;
      }
      if (first === "min") {
        const severity = remainder.toLowerCase() as AdvisorSeverity;
        if (!["aside", "concern", "blocker"].includes(severity)) {
          ctx.ui.notify("Usage: /advisor min aside|concern|blocker", "warning");
          return;
        }
        const previous = config;
        config = { ...config, minSeverity: severity };
        const saved = saveConfig(config);
        if (!saved.ok) {
          config = previous;
          ctx.ui.notify(saved.error, "warning");
          return;
        }
        ctx.ui.notify(`Advisor minimum severity: ${severity}.`, "info");
        return;
      }

      ctx.ui.notify(statusText(ctx), "info");
    },
  });
}
