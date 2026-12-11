/**
 * advisor/runtime — stateful, asynchronous background advisor runtime.
 *
 * Owns a persistent AgentContext, a serialized `#drain()` queue with delta
 * coalescing, backlog wait gating (`syncBacklog`), per-cycle isolated `advise`
 * tool closures backed by `AdvisorEmissionGuard`, `finishTurn` step capping,
 * enforceable timeout/abort racing, committed history updates, and usage
 * attribution.
 *
 * All Pi SDK runtime dependencies (`runLoop`, `streamFn`, `readOnlyTools`) are
 * injected so this module has zero runtime imports outside Node stdlib and can
 * be unit-tested directly under `node --test`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AgentMessage,
  AgentTool,
  AgentToolResult,
  StreamFn,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import {
  buildAdvisorUsageRecord,
  isAdvisorSeverity,
  type AdvisorConfig,
  type AdvisorSeverity,
  type AdvisorSyncBacklog,
  type AdvisorUsageRecord,
} from "./config.ts";
import { isPathWithinWorkspace } from "./workspace-tools.ts";
import {
  AdvisorEmissionGuard,
  type GuardedAdvisorNote,
} from "./emission-guard.ts";

export const DEFAULT_NUMERIC_BACKLOG_TIMEOUT_MS = 30_000;

export type AdvisorRuntimeStatus = "idle" | "running" | "error" | "disposed";

export interface QueuedDelta {
  /** Primary turn index associated with this delta. */
  reviewedTurn: number;
  /** One or more user message payloads to append to the advisor context. */
  messages: string[];
  /** Primary session entry ID covered by this delta (for committed cursor tracking). */
  cursorId?: string;
}

export interface AcceptedAdvisorNote extends GuardedAdvisorNote {
  reviewedTurn: number;
  displacedId?: number;
}

export type RunAgentLoopFn = (
  prompts: AgentMessage[],
  context: AgentContext,
  config: AgentLoopConfig,
  emit: (event: AgentEvent) => Promise<void> | void,
  signal: AbortSignal | undefined,
  streamFn: StreamFn,
) => Promise<AgentMessage[]>;

export interface ResolvedModelInfo {
  model: Model<any>;
  label: string;
}

export interface AdvisorRuntimeOptions {
  /** Base system prompt (from `extensions/advisor.md`). */
  baseSystemPrompt: string;
  /** Optional standing project context (e.g. `AGENTS.md`). */
  projectContext?: string;
  /** Read-only investigative tools (`read`, `grep`, `find`, `ls`), already workspace-scoped. */
  readOnlyTools: readonly AgentTool<any>[];
  /** `runAgentLoop` from `@earendil-works/pi-agent-core` (or test stub). */
  runLoop: RunAgentLoopFn;
  /** Stream function delegating to `ctx.modelRegistry.streamSimple`. */
  streamFn: StreamFn;
  /** Resolve the active advisor model at the start of each review. */
  resolveModel: () => ResolvedModelInfo | { error: string };
  /** Read current advisor configuration dynamically. */
  getConfig: () => AdvisorConfig;
  /** Optional session ID forwarded to provider options. */
  getSessionId?: () => string | undefined;
  /** Invoked whenever `advise` accepts a note. */
  onNoteAccepted: (note: AcceptedAdvisorNote) => void;
  /** Optional predicate indicating whether a previously accepted note is still buffered and displaceable. */
  canDisplaceNote?: (id: number) => boolean;
  /** Invoked when a batch completes cleanly with its covered cursorId. */
  onBatchCompleted?: (cursorId: string | undefined) => void;
  /** Invoked when a batch fails, times out, or is aborted before completing. */
  onBatchFailed?: (cursorId: string | undefined) => void;
  /** Invoked for each advisor assistant turn carrying usage metadata. */
  onUsage?: (record: AdvisorUsageRecord) => void;
  /** Invoked when runtime status changes (`idle`, `running`, `error`, `disposed`). */
  onStatusChange?: (status: AdvisorRuntimeStatus, lastError?: string) => void;
  /** Optional debug logger. */
  debug?: (message: string) => void;
  /** Override numeric syncBacklog timeout (defaults to 30s; shortened in tests). */
  numericBacklogTimeoutMs?: number;
}

export interface AdvisorRuntimeStats {
  status: AdvisorRuntimeStatus;
  backlog: number;
  reviewsCompleted: number;
  notesEmitted: number;
  totalTokens: number;
  totalCost: number;
  lastError?: string;
}

export const ADVISE_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    note: {
      type: "string",
      description:
        "Concrete, concise finding citing the exact file, symbol, or command and what is wrong or risky.",
    },
    severity: {
      type: "string",
      enum: ["nit", "concern", "blocker"],
      description:
        'Severity: "nit" (quiet aside, never interrupts), "concern" (material risk/wrong direction, steers after turn), "blocker" (critical defect/broken invariant/data loss, interrupts immediately). Defaults to "nit".',
    },
  },
  required: ["note"],
  additionalProperties: false,
} as const;

/**
 * Load standing project instructions (`AGENTS.md`) from `cwd` if present.
 */
export function loadProjectContext(cwd: string, maxChars = 12_000): string | undefined {
  const candidates = [join(cwd, "AGENTS.md"), join(cwd, "agents.md")];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const check = isPathWithinWorkspace(path, cwd);
    if (!check.allowed) continue;
    try {
      const content = readFileSync(check.resolvedPath, "utf8").trim();
      if (!content) continue;
      return content.length <= maxChars
        ? content
        : `${content.slice(0, maxChars)}\n… [truncated]`;
    } catch {
      continue;
    }
  }
  return undefined;
}

export function buildAdvisorSystemPrompt(baseSystemPrompt: string, projectContext?: string): string {
  const base = baseSystemPrompt.trim();
  if (!projectContext?.trim()) return base;
  return `${base}\n\n<project-context>\n${projectContext.trim()}\n</project-context>`;
}

function isLlmMessage(message: AgentMessage): message is Message {
  return (
    message.role === "system" ||
    message.role === "user" ||
    message.role === "assistant" ||
    message.role === "toolResult"
  );
}

/**
 * Remove any trailing assistant message containing a toolCall without a
 * matching toolResult (e.g. when a review stopped at the step cap).
 */
function stripTrailingDanglingToolCalls(messages: readonly AgentMessage[]): AgentMessage[] {
  const copy = [...messages];
  while (copy.length > 0) {
    const last = copy[copy.length - 1];
    if (last.role === "assistant" && Array.isArray(last.content)) {
      const hasToolCall = last.content.some(
        (part) => part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall",
      );
      if (hasToolCall) {
        copy.pop();
        continue;
      }
    }
    break;
  }
  return copy;
}

export class AdvisorRuntime {
  private readonly options: AdvisorRuntimeOptions;
  private readonly guard = new AdvisorEmissionGuard();
  private readonly systemPrompt: string;
  private readonly numericBacklogTimeoutMs: number;

  private messages: AgentMessage[];
  private pending: QueuedDelta[] = [];
  private draining = false;
  private activeReviewAbort: AbortController | undefined;
  private activeCycleId = 0;
  private runGeneration = 0;

  private status: AdvisorRuntimeStatus = "idle";
  private lastError: string | undefined;
  private reviewsCompleted = 0;
  private notesEmitted = 0;
  private totalTokens = 0;
  private totalCost = 0;
  private disposed = false;

  private backlogListeners = new Set<() => void>();

  constructor(options: AdvisorRuntimeOptions) {
    this.options = options;
    this.numericBacklogTimeoutMs =
      options.numericBacklogTimeoutMs ?? DEFAULT_NUMERIC_BACKLOG_TIMEOUT_MS;
    this.systemPrompt = buildAdvisorSystemPrompt(
      options.baseSystemPrompt,
      options.projectContext,
    );
    this.messages = this.createInitialMessages();
  }

  private createInitialMessages(): AgentMessage[] {
    return [
      {
        role: "system",
        content: this.systemPrompt,
        timestamp: Date.now(),
      },
    ];
  }

  /**
   * Create a per-cycle `advise` tool closure bound to `cycleId`, `runGen`, and
   * `reviewedTurn`. Late tool calls from timed-out or cancelled cycles are
   * cleanly rejected without affecting newer cycles or runs.
   */
  private createCycleAdviseTool(
    cycleId: number,
    runGen: number,
    reviewedTurn: number,
    cycleSignal: AbortSignal,
    isCycleActive: () => boolean,
  ): AgentTool<typeof ADVISE_TOOL_PARAMETERS> {
    return {
      name: "advise",
      label: "Advise",
      description:
        "Emit a concrete advisory note to the primary coding agent. Stay silent (do not call advise) if there is no actionable issue.",
      parameters: ADVISE_TOOL_PARAMETERS,
      execute: async (_toolCallId, params, signal): Promise<AgentToolResult> => {
        if (
          this.disposed ||
          !isCycleActive() ||
          cycleSignal.aborted ||
          signal?.aborted ||
          cycleId !== this.activeCycleId ||
          runGen !== this.runGeneration
        ) {
          return {
            content: [{ type: "text", text: "Review was cancelled; note discarded." }],
            details: { accepted: false, cancelled: true },
          };
        }
        const rawNote = typeof params?.note === "string" ? params.note : "";
        const rawSeverity =
          typeof params?.severity === "string" ? params.severity.trim().toLowerCase() : "nit";
        const severity: AdvisorSeverity = isAdvisorSeverity(rawSeverity) ? rawSeverity : "nit";

        const config = this.options.getConfig();
        const decision = this.guard.evaluate(
          { note: rawNote, severity },
          {
            minSeverity: config.minSeverity,
            maxNotesPerUpdate: config.maxNotesPerUpdate,
            canDisplace: this.options.canDisplaceNote,
          },
        );

        if (!decision.accepted) {
          return {
            content: [{ type: "text", text: decision.reason }],
            details: { accepted: false, reason: decision.reason },
          };
        }

        this.notesEmitted += 1;
        this.options.onNoteAccepted({
          ...decision.entry,
          reviewedTurn,
          ...(decision.displacedId !== undefined ? { displacedId: decision.displacedId } : {}),
        });

        return {
          content: [{ type: "text", text: `Accepted (${decision.entry.severity}).` }],
          details: { accepted: true, id: decision.entry.id, severity: decision.entry.severity },
        };
      },
    };
  }

  private setStatus(next: AdvisorRuntimeStatus, error?: string): void {
    this.status = next;
    this.lastError = error;
    try {
      this.options.onStatusChange?.(next, error);
    } catch {
      // Status callbacks must never break the drain loop.
    }
  }

  private notifyBacklog(): void {
    for (const listener of [...this.backlogListeners]) {
      listener();
    }
  }

  get backlog(): number {
    return (this.draining ? 1 : 0) + this.pending.length;
  }

  getStats(): AdvisorRuntimeStats {
    return {
      status: this.status,
      backlog: this.backlog,
      reviewsCompleted: this.reviewsCompleted,
      notesEmitted: this.notesEmitted,
      totalTokens: this.totalTokens,
      totalCost: this.totalCost,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /** Expose a shallow copy of committed context messages for inspection/testing. */
  getMessages(): readonly AgentMessage[] {
    return [...this.messages];
  }

  /**
   * Start a new primary user run: invalidates any in-flight review from the
   * prior run and clears per-run dedup state.
   */
  startRun(): void {
    this.runGeneration += 1;
    this.abortActive();
    this.guard.startRun();
  }

  /** Enqueue a transcript delta for asynchronous background review. */
  enqueue(delta: QueuedDelta): void {
    if (this.disposed || delta.messages.length === 0) return;
    this.pending.push(delta);
    this.notifyBacklog();
    if (!this.draining) {
      void this.drain();
    }
  }

  /**
   * Abort any in-flight review (e.g. when model changes or advisor is toggled off)
   * without permanently disposing the runtime.
   */
  abortActive(): void {
    this.activeCycleId += 1;
    this.activeReviewAbort?.abort();
    this.activeReviewAbort = undefined;
  }

  /** Reset conversation history and pending queue while keeping the runtime usable. */
  reset(): void {
    this.runGeneration += 1;
    this.abortActive();
    this.pending = [];
    this.guard.startRun();
    this.messages = this.createInitialMessages();
    if (!this.disposed) {
      this.setStatus("idle", undefined);
    }
    this.notifyBacklog();
  }

  /** Permanently shut down the runtime, aborting in-flight work and releasing waiters. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.runGeneration += 1;
    this.abortActive();
    this.pending = [];
    this.setStatus("disposed", undefined);
    this.notifyBacklog();
  }

  /**
   * Catch-up gating (`advisor.syncBacklog`):
   *   - "off": immediate return
   *   - 1 | 3 | 5: wait until backlog <= N, capped at `numericBacklogTimeoutMs` (30s)
   *   - "strict": wait until backlog === 0 (optionally capped by `maxStrictWaitMs`)
   * Always unblocks immediately on `signal` abort or `dispose()`.
   */
  async waitForBacklog(
    policy: AdvisorSyncBacklog,
    signal?: AbortSignal,
    maxStrictWaitMs?: number,
  ): Promise<void> {
    if (this.disposed || policy === "off") return;
    const target = policy === "strict" ? 0 : policy;
    if (this.backlog <= target || signal?.aborted) return;

    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.backlogListeners.delete(check);
        signal?.removeEventListener("abort", finish);
        resolve();
      };

      const check = () => {
        if (this.disposed || this.backlog <= target || signal?.aborted) {
          finish();
        }
      };

      this.backlogListeners.add(check);
      signal?.addEventListener("abort", finish, { once: true });

      const waitCapMs =
        policy === "strict" ? maxStrictWaitMs : this.numericBacklogTimeoutMs;
      if (waitCapMs !== undefined && waitCapMs > 0) {
        timer = setTimeout(finish, waitCapMs);
        timer.unref?.();
      }
    });
  }

  private takeCoalescedBatch(): QueuedDelta | undefined {
    if (this.pending.length === 0) return undefined;
    if (this.pending.length === 1) return this.pending.shift();

    const all = this.pending;
    this.pending = [];
    const messages: string[] = [];
    let latestTurn = all[0].reviewedTurn;
    let latestCursorId = all[0].cursorId;
    for (const item of all) {
      messages.push(...item.messages);
      if (item.reviewedTurn > latestTurn) latestTurn = item.reviewedTurn;
      if (item.cursorId) latestCursorId = item.cursorId;
    }
    return { reviewedTurn: latestTurn, messages, cursorId: latestCursorId };
  }

  private async drain(): Promise<void> {
    if (this.draining || this.disposed) return;
    this.draining = true;

    try {
      while (!this.disposed && this.pending.length > 0) {
        const batch = this.takeCoalescedBatch();
        if (!batch) break;

        const config = this.options.getConfig();
        if (!config.enabled) {
          this.pending = [];
          break;
        }

        await this.runSingleBatch(batch, config);
        this.notifyBacklog();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.options.debug?.(`drain error: ${msg}`);
      if (!this.disposed) {
        this.setStatus("error", msg);
      }
    } finally {
      this.draining = false;
      if (!this.disposed && this.status === "running") {
        this.setStatus(this.lastError ? "error" : "idle", this.lastError);
      }
      this.notifyBacklog();
    }
  }

  private failBatch(cursorId: string | undefined): void {
    this.pending = [];
    this.options.onBatchFailed?.(cursorId);
  }

  private async runSingleBatch(batch: QueuedDelta, config: AdvisorConfig): Promise<void> {
    const resolved = this.options.resolveModel();
    if ("error" in resolved) {
      this.options.debug?.(`model error: ${resolved.error}`);
      this.setStatus("error", resolved.error);
      this.failBatch(batch.cursorId);
      return;
    }

    const cycleId = ++this.activeCycleId;
    const runGen = this.runGeneration;
    this.guard.startUpdate();
    this.setStatus("running", undefined);

    const controller = new AbortController();
    this.activeReviewAbort = controller;

    let timedOut = false;
    let hitStepCap = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, config.timeoutMs);
    timer.unref?.();

    const prompts: AgentMessage[] = batch.messages.map((text) => ({
      role: "user" as const,
      content: text,
      timestamp: Date.now(),
    }));

    // Per-cycle isolated context and advise tool so a hung/cancelled loop can
    // never mutate committed history or leak notes into a later cycle.
    let cycleActive = true;
    const cycleTools: AgentTool<any>[] = [
      ...this.options.readOnlyTools,
      this.createCycleAdviseTool(cycleId, runGen, batch.reviewedTurn, controller.signal, () => cycleActive),
    ];
    const cycleContext: AgentContext = {
      messages: [...this.messages],
      tools: cycleTools,
    };

    let steps = 0;
    let stopError: string | undefined;

    const loopConfig: AgentLoopConfig = {
      model: resolved.model,
      convertToLlm: (messages) => messages.filter(isLlmMessage),
      sessionId: this.options.getSessionId?.(),
      reasoning: "off",
      finishTurn: () => {
        steps += 1;
        if (steps >= config.maxStepsPerReview) {
          hitStepCap = true;
          return { action: "end" };
        }
        return undefined;
      },
    };

    const handleEvent = (event: AgentEvent) => {
      if (this.disposed || cycleId !== this.activeCycleId || runGen !== this.runGeneration) {
        return;
      }
      if (event.type === "turn_end") {
        const msg = event.message;
        if (msg.role === "assistant") {
          const assistant = msg as AssistantMessage;
          this.recordUsage(assistant, resolved, batch.reviewedTurn);
          if (assistant.stopReason === "error") {
            stopError = assistant.errorMessage ?? "Advisor model returned an error.";
          }
        }
      }
    };

    // Race runLoop against controller abort so a provider that ignores AbortSignal
    // cannot pin the drain queue or strict waits indefinitely.
    const loopPromise = this.options.runLoop(
      prompts,
      cycleContext,
      loopConfig,
      handleEvent,
      controller.signal,
      this.options.streamFn,
    );
    // Prevent unhandled rejection if the detached loop rejects after we race past it.
    loopPromise.catch(() => {});

    const abortPromise = new Promise<never>((_resolve, reject) => {
      const onAbort = () => {
        reject(new Error(timedOut ? `Advisor timed out after ${config.timeoutMs}ms` : "Advisor review aborted"));
      };
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      const added = await Promise.race([loopPromise, abortPromise]);

      if (this.disposed || cycleId !== this.activeCycleId || runGen !== this.runGeneration) {
        this.failBatch(batch.cursorId);
        return;
      }

      if (timedOut) {
        this.options.debug?.(`review timed out after ${config.timeoutMs}ms`);
        this.setStatus("error", `Advisor timed out after ${config.timeoutMs}ms`);
        this.failBatch(batch.cursorId);
        return;
      }

      if (stopError) {
        this.options.debug?.(`review model error: ${stopError}`);
        this.setStatus("error", stopError);
        this.failBatch(batch.cursorId);
        return;
      }

      // Pi's runAgentLoop returns the newly produced messages without mutating
      // the supplied context. Commit them cleanly here.
      const toCommit = hitStepCap ? stripTrailingDanglingToolCalls(added) : added;
      if (toCommit.length > 0) {
        this.messages.push(...toCommit);
      }

      if (hitStepCap) {
        this.options.debug?.(`review reached maxStepsPerReview (${config.maxStepsPerReview})`);
      }

      this.reviewsCompleted += 1;
      this.setStatus("idle", undefined);
      this.options.onBatchCompleted?.(batch.cursorId);
    } catch (error) {
      this.failBatch(batch.cursorId);
      if (this.disposed || cycleId !== this.activeCycleId || runGen !== this.runGeneration) {
        return;
      }
      const msg = timedOut
        ? `Advisor timed out after ${config.timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
      this.options.debug?.(`review failed: ${msg}`);
      this.setStatus("error", msg);
    } finally {
      cycleActive = false;
      clearTimeout(timer);
      if (this.activeReviewAbort === controller) {
        this.activeReviewAbort = undefined;
      }
    }
  }

  private recordUsage(
    assistant: AssistantMessage,
    resolved: ResolvedModelInfo,
    reviewedTurn: number,
  ): void {
    const usage = assistant.usage;
    if (!usage) return;
    const tokens =
      usage.totalTokens ??
      (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    this.totalTokens += tokens;
    if (typeof usage.cost?.total === "number") {
      this.totalCost += usage.cost.total;
    }

    const record = buildAdvisorUsageRecord(
      assistant,
      { provider: resolved.model.provider, id: resolved.model.id },
      `turn ${reviewedTurn + 1}`,
    );
    if (!record) return;
    try {
      this.options.onUsage?.(record);
    } catch (error) {
      this.options.debug?.(
        `cannot record advisor usage: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
