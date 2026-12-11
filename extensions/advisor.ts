/**
 * advisor
 *
 * Asynchronous, stateful, read-only tool-equipped background advisor for Pi.
 * Watches the primary agent's incremental transcript deltas, investigates the
 * workspace with workspace-confined read/grep/find/ls, and injects structured
 * `<advisory>` notes via Pi's steer / followUp / nextTurn channels.
 *
 * Commands:
 *   /advisor                       status and help
 *   /advisor on|off                enable or disable (persisted)
 *   /advisor model [spec|clear]    pick or set the advisor model
 *   /advisor min <severity>        nit | concern | blocker
 *   /advisor mode <mode>           turn | agent-end
 *   /advisor sync <policy>         off | 1 | 3 | 5 | strict
 *   /advisor status                show runtime status, tokens, cost
 *
 * Settings live under `advisor` in ~/.pi/agent/settings.json.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import {
  createReadOnlyTools,
  getMarkdownTheme,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRegistry,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { Box, Markdown } from "@earendil-works/pi-tui";
import {
  ADVISOR_NOTE_CUSTOM_TYPE,
  AdvisorRuntime,
  DeferredNoteQueue,
  buildAdvisorCompletions,
  buildTranscriptDelta,
  deliveryChannelToSendOptions,
  formatAdvisoryXml,
  isAdvisorReviewMode,
  isAdvisorSeverity,
  loadAdvisorConfigFromFile,
  loadProjectContext,
  parseSyncBacklog,
  resolveAdvisorDeliveryChannel,
  saveAdvisorConfigToFile,
  wrapToolsWithWorkspaceBoundary,
  type AcceptedAdvisorNote,
  type AdvisorConfig,
  type AdvisorRuntimeStatus,
  type AdvisorSeverity,
  type ModelCandidateLike,
  type ResolvedModelInfo,
  type SessionEntryLike,
} from "./lib/advisor/index.ts";
import { selectModel } from "./lib/model-picker.ts";
import { resolveReviewerModelSpec } from "./lib/model-list.ts";
import { formatAdvisorStatusPill } from "./lib/status-ui.ts";
import { defaultSettingsPath, settingWarnings, watchSettings } from "./lib/settings.ts";

const STATUS_KEY = "advisor";
const BASE_SYSTEM_PROMPT = readFileSync(new URL("./advisor.md", import.meta.url), "utf8").trim();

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

function isOnlyBackgroundReviewTurn(event: TurnEndEvent): boolean {
  if (event.message.role !== "assistant" || event.toolResults.length === 0) return false;
  const calls = event.message.content.filter(
    (part): part is { type: "toolCall"; id: string; name: string } => part.type === "toolCall",
  );
  if (calls.length === 0) return false;
  const results = new Map(event.toolResults.map((r) => [r.toolCallId, r]));
  return calls.every((call) => {
    if (call.name !== "review") return false;
    const result = results.get(call.id);
    if (!result || result.isError) return false;
    const text = extractText(result.content).trim();
    return /^(Review started in the background|Steering message delivered)/i.test(text);
  });
}

function shortModelLabel(spec: string | undefined): string {
  if (!spec) return "session";
  const slash = spec.indexOf("/");
  return slash === -1 ? spec : spec.slice(slash + 1);
}

function resolveAdvisorModel(
  ctx: ExtensionContext,
  config: AdvisorConfig,
): ResolvedModelInfo | { error: string } {
  if (!config.model) {
    const active = ctx.model;
    if (!active) return { error: "No session model is active." };
    return { model: active as Model<any>, label: `${active.provider}/${active.id}` };
  }
  const resolved = resolveReviewerModelSpec(
    config.model,
    ctx.modelRegistry.getAvailable(),
    ctx.modelRegistry.getAll(),
  );
  if (!resolved.ok) return { error: resolved.error };
  const model = ctx.modelRegistry.find(resolved.provider, resolved.id);
  if (!model) return { error: `Model ${resolved.spec} is not available.` };
  return { model: model as Model<any>, label: resolved.spec };
}

export default function (pi: ExtensionAPI) {
  let config = loadConfig();
  let runtime: AdvisorRuntime | undefined;
  let runtimeCwd: string | undefined;

  // Separate committed vs enqueued cursors so failed/cancelled batches are not
  // permanently skipped on the next eligible review.
  let committedCursorId: string | undefined;
  let enqueuedCursorId: string | undefined;

  let primaryTurnIndex = -1;
  let primaryMidTurn = false;
  /** True from before_agent_start until agent_settled finishes. */
  let runActive = false;
  /** True between agent_before_settle and agent_settled while final abort outcome is unknown. */
  let settling = false;
  let userAborted = false;
  let immuneTurnsRemaining = 0;
  let cooldownArmedTurn = -1;
  let eligibleUpdatesInRun = 0;
  /** Turn index at which a steering note was actually delivered (for loop guard). */
  let lastSteerTurn = -1;
  let lastNote: { severity: AdvisorSeverity; note: string } | undefined;
  let lastError: string | undefined;
  let runtimeStatus: AdvisorRuntimeStatus = "idle";

  const deferredQueue = new DeferredNoteQueue();

  let latestCtx: ExtensionContext | undefined;
  let latestUiCtx: ExtensionContext | undefined;
  let latestModelRegistry: ModelRegistry | undefined;
  let unwatchSettings: (() => void) | undefined;

  function rememberCtx(ctx: ExtensionContext): void {
    latestCtx = ctx;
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

  function refreshStatus(ctx?: ExtensionContext): void {
    if (ctx) rememberCtx(ctx);
    const target = ctx?.hasUI ? ctx : latestUiCtx;
    if (!target?.hasUI) return;
    const text = formatAdvisorStatusPill(
      target.ui.theme,
      config.enabled,
      shortModelLabel(config.model),
      Boolean(lastError),
      runtimeStatus === "running",
    );
    const apply = () => {
      try {
        target.ui.setStatus(STATUS_KEY, text);
      } catch (error) {
        debug(`status update failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    apply();
    const deferred = setTimeout(apply, 0);
    deferred.unref?.();
  }

  function disableAndDispose(): void {
    deferredQueue.clear();
    runtime?.dispose();
    runtime = undefined;
    runtimeCwd = undefined;
    runtimeStatus = "idle";
    enqueuedCursorId = committedCursorId;
  }

  function safeSendMessage(
    content: string,
    options: { deliverAs: "steer" | "followUp" | "nextTurn"; triggerTurn: boolean },
  ): boolean {
    try {
      // Pi 1.9.1's `pi.sendMessage` returns `void` synchronously (not a Promise),
      // though its .d.ts declares `Promise<void>`. Handle both safely without
      // chaining `.catch()` on `void`.
      const maybePromise: unknown = pi.sendMessage(
        {
          customType: ADVISOR_NOTE_CUSTOM_TYPE,
          content,
          display: true,
        },
        options,
      );
      if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
        Promise.resolve(maybePromise).catch((error) => {
          debug(`sendMessage rejected: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      return true;
    } catch (error) {
      debug(`sendMessage threw: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  function deliverNote(note: {
    id: number;
    severity: AdvisorSeverity;
    note: string;
    reviewedTurn: number;
  }): "deferred" | "steer" | "aside" | "preserve" | "failed" {
    const ctx = latestCtx;
    const aborted = userAborted || Boolean(ctx?.signal?.aborted);

    // While settling (or active with no live core abort signal), the final
    // Esc/abort outcome is not yet known; buffer until `agent_settled`.
    if (!aborted && (settling || (runActive && !ctx?.signal))) {
      deferredQueue.push(note);
      debug(`buffered ${note.severity} note #${note.id} until agent_settled`);
      return "deferred";
    }

    const primaryIdle = !runActive && (ctx ? ctx.isIdle() : true);

    const channel = resolveAdvisorDeliveryChannel({
      severity: note.severity,
      primaryMidTurn,
      primaryIdle,
      userAborted: aborted,
      immuneTurnsRemaining,
      continueSeverity: config.continueSeverity,
    });

    if (channel === "defer") {
      deferredQueue.push(note);
      debug(`deferred ${note.severity} note #${note.id} until turn_end`);
      return "deferred";
    }

    const turnsAgo = Math.max(0, primaryTurnIndex - note.reviewedTurn);
    const xml = formatAdvisoryXml({
      severity: note.severity,
      note: note.note,
      turnsAgo,
    });
    const sendOptions = deliveryChannelToSendOptions(channel);

    debug(`deliver note #${note.id} (${note.severity}) via ${channel} (turns_ago=${turnsAgo})`);
    const ok = safeSendMessage(xml, sendOptions);
    if (!ok) return "failed";

    lastNote = { severity: note.severity, note: note.note };

    if (channel === "steer") {
      lastSteerTurn = primaryTurnIndex;
      if (!primaryIdle && config.immuneTurns > 0) {
        immuneTurnsRemaining = config.immuneTurns;
        cooldownArmedTurn = primaryTurnIndex;
      }
    }

    return channel;
  }

  function flushDeferredNotes(): boolean {
    const notes = deferredQueue.flush();
    let steered = false;
    for (const note of notes) {
      const outcome = deliverNote(note);
      if (outcome === "steer") steered = true;
    }
    return steered;
  }

  function handleAcceptedNote(note: AcceptedAdvisorNote): void {
    if (note.displacedId !== undefined) {
      deferredQueue.removeById(note.displacedId);
    }
    deliverNote(note);
  }

  function ensureRuntime(ctx: ExtensionContext): AdvisorRuntime {
    if (runtime && runtimeCwd === ctx.cwd) return runtime;
    runtime?.dispose();
    runtimeCwd = ctx.cwd;
    const projectContext = loadProjectContext(ctx.cwd);
    const readOnlyTools = wrapToolsWithWorkspaceBoundary(
      createReadOnlyTools(ctx.cwd),
      ctx.cwd,
    );

    runtime = new AdvisorRuntime({
      baseSystemPrompt: BASE_SYSTEM_PROMPT,
      projectContext,
      readOnlyTools,
      runLoop: runAgentLoop,
      streamFn: (model, transcriptContext, options) => {
        const activeCtx = latestCtx ?? ctx;
        return activeCtx.modelRegistry.streamSimple(model, transcriptContext, options);
      },
      resolveModel: () => resolveAdvisorModel(latestCtx ?? ctx, config),
      getConfig: () => config,
      getSessionId: () => (latestCtx ?? ctx).sessionManager.getSessionId(),
      onNoteAccepted: handleAcceptedNote,
      canDisplaceNote: (id) => deferredQueue.has(id),
      onBatchCompleted: (cursorId) => {
        if (cursorId) committedCursorId = cursorId;
      },
      onBatchFailed: () => {
        // Roll enqueued cursor back to last committed point so the next
        // eligible review re-includes missed turns without tight retry loops.
        enqueuedCursorId = committedCursorId;
      },
      onUsage: (record) => {
        pi.appendUsage(record);
      },
      onStatusChange: (status, error) => {
        runtimeStatus = status;
        lastError = error;
        refreshStatus();
      },
      debug,
    });
    return runtime;
  }

  function enqueueDelta(ctx: ExtensionContext, reviewedTurn: number): boolean {
    const entries = ctx.sessionManager.getBranch() as unknown as SessionEntryLike[];
    const delta = buildTranscriptDelta(entries, enqueuedCursorId, {
      includeReasoning: config.includeReasoning,
      cwd: ctx.cwd,
    });
    if (delta.messages.length === 0) {
      if (delta.nextCursorId) {
        enqueuedCursorId = delta.nextCursorId;
        if (!runtime || runtime.backlog === 0) {
          committedCursorId = delta.nextCursorId;
        }
      }
      debug(`turn ${reviewedTurn}: empty delta, skipped`);
      return false;
    }
    enqueuedCursorId = delta.nextCursorId;
    const rt = ensureRuntime(ctx);
    rt.enqueue({
      reviewedTurn,
      messages: delta.messages,
      cursorId: delta.nextCursorId,
    });
    debug(
      `turn ${reviewedTurn}: enqueued delta (${delta.entryCount} entries, ${delta.messages.length} chunk(s), backlog=${rt.backlog})`,
    );
    return true;
  }

  pi.on("session_start", async (_event, ctx) => {
    rememberCtx(ctx);
    config = loadConfig();
    disableAndDispose();
    committedCursorId = undefined;
    enqueuedCursorId = undefined;
    primaryTurnIndex = -1;
    primaryMidTurn = false;
    runActive = false;
    settling = false;
    userAborted = false;
    immuneTurnsRemaining = 0;
    cooldownArmedTurn = -1;
    eligibleUpdatesInRun = 0;
    lastSteerTurn = -1;
    lastError = undefined;
    refreshStatus(ctx);

    for (const warning of settingWarnings(["advisor"])) {
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
    }

    unwatchSettings?.();
    unwatchSettings = watchSettings(({ keys }) => {
      if (!keys.includes("advisor")) return;
      const previous = config;
      config = loadConfig();
      if (!config.enabled) {
        disableAndDispose();
      } else if (config.model !== previous.model) {
        deferredQueue.clear();
        runtime?.abortActive();
        enqueuedCursorId = committedCursorId;
      }
      refreshStatus(ctx);
    });
  });

  pi.on("model_select", async (_event, ctx) => {
    rememberCtx(ctx);
    // When inheriting the session model, switching models invalidates any
    // in-flight review and undelivered notes from the old model.
    if (!config.model) {
      deferredQueue.clear();
      runtime?.abortActive();
      enqueuedCursorId = committedCursorId;
    }
    refreshStatus(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    rememberCtx(ctx);
    runActive = true;
    settling = false;
    if (event.messageType === "user") {
      userAborted = false;
      immuneTurnsRemaining = 0;
      cooldownArmedTurn = -1;
      eligibleUpdatesInRun = 0;
      lastSteerTurn = -1;
      deferredQueue.clear();
      runtime?.startRun();
    }
    refreshStatus(ctx);
  });

  pi.on("turn_start", async (_event, ctx) => {
    rememberCtx(ctx);
    runActive = true;
    primaryMidTurn = true;
    primaryTurnIndex += 1;
  });

  pi.on("turn_end", async (event, ctx) => {
    rememberCtx(ctx);
    primaryMidTurn = false;

    const aborted = event.outcome !== "completed" || Boolean(ctx.signal?.aborted);
    if (aborted) {
      userAborted = true;
      // Flush deferred notes after latching userAborted so they route to `preserve`.
      flushDeferredNotes();
      debug(`turn ${event.turnIndex}: skipped (outcome=${event.outcome})`);
      return;
    }

    // Flush deferred notes before decrementing cooldown so an immune turn
    // actually protects its boundary; do not consume a cooldown armed during
    // this same turn (e.g. a mid-turn blocker starts its N full turns at N+1).
    const steeredOnFlush = flushDeferredNotes();
    if (!steeredOnFlush && immuneTurnsRemaining > 0 && primaryTurnIndex > cooldownArmedTurn) {
      immuneTurnsRemaining -= 1;
    }

    if (!config.enabled) return;

    const hadToolCalls = event.toolResults.length > 0;
    if (isOnlyBackgroundReviewTurn(event)) {
      debug(`turn ${event.turnIndex}: skipped (background review tool only)`);
      return;
    }
    if (!hadToolCalls && lastSteerTurn === primaryTurnIndex - 1) {
      debug(`turn ${event.turnIndex}: skipped (immediate no-tool reply after steering note)`);
      return;
    }

    if (config.reviewMode !== "turn") return;

    eligibleUpdatesInRun += 1;
    if (eligibleUpdatesInRun % config.reviewInterval !== 0) {
      debug(
        `turn ${event.turnIndex}: skipped by reviewInterval (${eligibleUpdatesInRun}/${config.reviewInterval})`,
      );
      return;
    }

    enqueueDelta(ctx, primaryTurnIndex);

    if (config.syncBacklog !== "off" && runtime) {
      await runtime.waitForBacklog(config.syncBacklog, ctx.signal);
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    rememberCtx(ctx);
    primaryMidTurn = false;
    settling = true;

    const aborted =
      userAborted ||
      event.outcome !== "completed" ||
      Boolean(ctx.signal?.aborted);
    if (aborted) {
      userAborted = true;
      flushDeferredNotes();
      return;
    }

    if (!config.enabled) return;

    if (config.reviewMode === "agent-end") {
      enqueueDelta(ctx, Math.max(0, primaryTurnIndex));
    }

    // Only block on strict settlement when Pi supplies a live abort signal;
    // on Pi 1.9.1 ctx.signal is cleared before agent_before_settle, so
    // blocking here would not be Esc-interruptible.
    if (config.syncBacklog === "strict" && runtime && ctx.signal) {
      await runtime.waitForBacklog("strict", ctx.signal);
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    rememberCtx(ctx);
    primaryMidTurn = false;
    if (event.aborted) {
      userAborted = true;
    }
    settling = false;
    runActive = false;
    // Flush any notes buffered across the settle boundary now that the final
    // aborted outcome is known.
    flushDeferredNotes();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    unwatchSettings?.();
    unwatchSettings = undefined;
    disableAndDispose();
    runtimeStatus = "disposed";
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  function statusText(ctx: ExtensionContext): string {
    const model = config.model
      ? shortModelLabel(config.model)
      : `session (${ctx.model ? shortModelLabel(`${ctx.model.provider}/${ctx.model.id}`) : "none"})`;
    const stats = runtime?.getStats();
    const lines = [
      `Advisor: ${config.enabled ? "on" : "off"} (${stats?.status ?? "idle"})`,
      `Model: ${model}`,
      `Mode: ${config.reviewMode} (interval ${config.reviewInterval}) · Sync: ${config.syncBacklog}${config.syncBacklog === "strict" ? " (settle wait degrades to async if Pi clears abort signal)" : ""}`,
      `Severity: min=${config.minSeverity} · continue=${config.continueSeverity} · immuneTurns=${config.immuneTurns}`,
    ];
    if (stats) {
      const costStr = stats.totalCost > 0 ? ` ($${stats.totalCost.toFixed(4)})` : "";
      lines.push(
        `Stats: ${stats.reviewsCompleted} reviews · ${stats.notesEmitted} notes · backlog ${stats.backlog} · ${stats.totalTokens} tokens${costStr}`,
      );
    }
    if (lastNote) lines.push(`Last note: [${lastNote.severity}] ${lastNote.note}`);
    if (lastError) lines.push(`Last error: ${lastError}`);
    lines.push("");
    lines.push(
      "Commands: /advisor on|off, /advisor model [spec|clear], /advisor min nit|concern|blocker, /advisor mode turn|agent-end, /advisor sync off|1|3|5|strict",
    );
    return lines.join("\n");
  }

  pi.registerMessageRenderer(ADVISOR_NOTE_CUSTOM_TYPE, (message, { outputPad }, theme) => {
    const content = typeof message.content === "string" ? message.content : "";
    const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Markdown(content, 0, 0, getMarkdownTheme()));
    return box;
  });

  pi.registerCommand("advisor", {
    description: "Background pair-programming advisor: on|off, model, min, mode, sync, status",
    getArgumentCompletions: (prefix) => buildAdvisorCompletions(prefix, modelCandidates()),
    handler: async (args, ctx) => {
      rememberCtx(ctx);
      const trimmed = (args ?? "").trim();
      const [first, ...rest] = trimmed.split(/\s+/);
      const remainder = rest.join(" ").trim();

      if (!first || first === "status" || first === "help") {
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
        if (!config.enabled) {
          disableAndDispose();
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
          deferredQueue.clear();
          runtime?.abortActive();
          enqueuedCursorId = committedCursorId;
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

      if (first === "min") {
        const severity = remainder.toLowerCase();
        if (!isAdvisorSeverity(severity)) {
          ctx.ui.notify("Usage: /advisor min nit|concern|blocker", "warning");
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

      if (first === "mode") {
        const mode = remainder.toLowerCase();
        if (!isAdvisorReviewMode(mode)) {
          ctx.ui.notify("Usage: /advisor mode turn|agent-end", "warning");
          return;
        }
        const previous = config;
        config = { ...config, reviewMode: mode };
        const saved = saveConfig(config);
        if (!saved.ok) {
          config = previous;
          ctx.ui.notify(saved.error, "warning");
          return;
        }
        ctx.ui.notify(`Advisor review mode: ${mode}.`, "info");
        return;
      }

      if (first === "sync") {
        const policy = parseSyncBacklog(remainder);
        if (policy === undefined) {
          ctx.ui.notify("Usage: /advisor sync off|1|3|5|strict", "warning");
          return;
        }
        const previous = config;
        config = { ...config, syncBacklog: policy };
        const saved = saveConfig(config);
        if (!saved.ok) {
          config = previous;
          ctx.ui.notify(saved.error, "warning");
          return;
        }
        ctx.ui.notify(`Advisor syncBacklog: ${policy}.`, "info");
        return;
      }

      ctx.ui.notify(statusText(ctx), "info");
    },
  });
}
