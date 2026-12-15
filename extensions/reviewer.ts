/**
 * Custom code reviewer extension for Pi.
 *
 * Adds:
 *   - `/review` command to configure the reviewer model and trigger isolated
 *     subagent reviews of PRs, staged/unstaged/uncommitted changes, branches,
 *     commits, or any custom target.
 *   - `review` tool so the active model can ask the reviewer subagent to review
 *     its own work.
 *
 * If a code-review skill (such as `code-review`) is installed in the session,
 * the reviewer subagent automatically loads and follows that skill instead of
 * the built-in fallback prompt (`extensions/reviewer.md`).
 *
 * The enabled state and configured model persist across sessions as
 * `reviewer.enabled` and `reviewer.model` in `~/.pi/agent/settings.json`.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  getAgentDir,
  getMarkdownTheme,
  truncateHead,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ModelRegistry,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  buildReviewCompletions,
  buildReviewFailureText,
  extractForwardedExtensionArgs,
  findCodeReviewSkill,
  formatReviewInspectorLines,
  isInspectorToggleKey,
  formatReviewerStatus,
  formatReviewModelDisplay,
  formatReviewUsage,
  formatReviewWidgetTail,
  getLatestToolCallSummary,
  loadReviewerConfig,
  parseReviewCommand,
  savePersistedReviewerThinking,
  resolveReviewerModelSpec,
  REVIEWER_SUBAGENT_ENV,
  runReviewSubagent,
  savePersistedReviewerModel,
  saveReviewerEnabled,
  shortModelLabel,
  type ActiveReviewStatusInfo,
  type ReviewMessage,
  type ReviewRunResult,
  type ReviewStatus,
  type SkillSummary,
} from "./lib/reviewer.ts";
import { selectModel, type ModelPick } from "./lib/model-picker.ts";
import { selectThinkingLevel, type ThinkingLevelSetting } from "./lib/thinking.ts";
import { formatReviewerStatusPill, formatToggleStatus } from "./lib/status-ui.ts";
import { defaultSettingsPath, settingWarnings, watchSettings } from "./lib/settings.ts";

const REVIEWER_DISABLED = "Reviewer is off. Use /review on to enable new reviews.";
const REVIEW_MESSAGE_TYPE = "reviewer-result";
const REVIEW_WIDGET_EXPAND_LINES = 12;
const REVIEW_WIDGET_LINE_MAX_WIDTH = 120;
const TRUNCATION_NOTICE_RESERVE = 256;

const FALLBACK_REVIEWER_PROMPT = (() => {
  try {
    return readFileSync(new URL("./reviewer.md", import.meta.url), "utf8").trim();
  } catch {
    return [
      "You are an independent senior software engineer performing a read-only code review.",
      "Do not modify files. Inspect the requested changes and surrounding code carefully,",
      "then provide a concise verdict and prioritized findings with exact file:line references.",
    ].join(" ");
  }
})();

const INTERACTIVE_TARGET_PRESETS = [
  { label: "staged — Staged git changes", target: "staged" },
  { label: "unstaged — Unstaged working tree changes", target: "unstaged" },
  { label: "uncommitted — All uncommitted changes (staged + unstaged)", target: "uncommitted" },
  { label: "branch — Current branch vs base branch", target: "branch" },
  { label: "commit — Latest commit (HEAD)", target: "commit HEAD" },
  { label: "pr — Current branch pull request", target: "pr" },
  { label: "Custom target…", target: "__custom__" },
] as const;

interface ReviewDetails {
  result: ReviewRunResult;
  isError: boolean;
}

const ReviewToolParams = Type.Object({
  target: Type.String({
    description:
      "What to review. Accepts shorthands ('staged', 'unstaged', 'uncommitted', 'diff', 'pr', 'pr 123', 'branch', 'branch main', 'commit', 'commit HEAD~2..HEAD') or a free-form description of files, diffs, PRs, or work to review.",
  }),
  focus: Type.Optional(
    Type.String({
      description:
        "Optional extra context or specific areas to focus on (e.g., correctness, security, edge cases, acceptance criteria, or summary of intent).",
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      description: "Optional working directory relative to the current workspace (defaults to session cwd).",
    }),
  ),
  steer: Type.Optional(
    Type.String({
      description:
        "Steering message for a review that is already running in the background. It is delivered to the reviewer before its next model call and does not start a new review.",
    }),
  ),
  reviewId: Type.Optional(
    Type.Number({ description: "Which running review to steer. Defaults to the most recent one." }),
  ),
});

function toSkillSummary(skill: Skill): SkillSummary {
  return {
    name: skill.name,
    description: skill.description,
    filePath: skill.filePath,
    baseDir: skill.baseDir,
    scope: skill.sourceInfo?.scope,
  };
}

function isFailedReview(result: ReviewRunResult): boolean {
  return result.status === "failed" || result.status === "aborted";
}

function truncateModelOutput(output: string): string {
  const initial = truncateHead(output);
  if (!initial.truncated) return output;

  const body = truncateHead(output, {
    maxLines: DEFAULT_MAX_LINES - 2,
    maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
  });
  const omittedBytes = initial.totalBytes - body.outputBytes;
  const notice = `[Review output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
  return body.content ? `${body.content}\n\n${notice}` : notice;
}

function selectReviewerModel(
  ctx: ExtensionCommandContext,
  currentSpec: string | undefined,
  initialQuery = "",
): Promise<ModelPick> {
  return selectModel(ctx, { title: "Select reviewer model", currentSpec, initialQuery });
}
function renderHelpText(): string {
  return [
    "Usage:",
    "  /review                        Interactive target selector",
    "  /review staged [notes]         Review staged git changes",
    "  /review unstaged [notes]       Review unstaged working tree changes",
    "  /review uncommitted [notes]    Review all uncommitted changes (alias: diff)",
    "  /review pr [#|url] [notes]     Review a pull request",
    "  /review branch [base] [notes]  Review current branch diff vs base",
    "  /review commit [ref] [notes]   Review a commit or range (default: HEAD)",
    "  /review <anything>             Free-form review target / instructions",
    "  /review on | off              Enable or disable new reviews (persisted)",
    "  /review model [provider/id]    Pick or set the reviewer model (persisted)",
    "  /review model clear            Reset to use the active session model",
    "  /review thinking [level]       Pick or set the reviewer thinking level (persisted)",
    "  /review thinking clear         Unset (session level, or model default if a model is pinned)",
    "  /review view                   Open review inspector overlay (Ctrl+R / Cmd+R)",
    "  /review cancel                 Cancel active background review(s)",
    "  /review status                 Show on/off state, model, and review skill",
  ].join("\n");
}

export default function (pi: ExtensionAPI) {
  // Never register recursive reviewer commands/tools inside a reviewer subagent.
  if (process.env[REVIEWER_SUBAGENT_ENV] === "1") {
    return;
  }

  interface ActiveReviewEntry {
    id: symbol;
    /** Small integer shown to the model and the user, e.g. "review 2". */
    label: number;
    source: "command" | "tool";
    target: string;
    targetSummary: string;
    requestedModel?: string;
    resolvedModel?: string;
    isRouterModel: boolean;
    skillName?: string;
    turns: number;
    activity?: string;
    outputText?: string;
    messages?: ReviewMessage[];
    status?: ReviewStatus;
    durationMs?: number;
    controller: AbortController;
    cancelledByUser: boolean;
    /** Set once the reviewer subagent is running; delivers steering messages. */
    steer?: (text: string) => boolean;
  }

  const initialCwd = process.cwd();
  const forwardedArgs = extractForwardedExtensionArgs(process.argv, initialCwd);
  let { enabled, model: configuredModel, thinking: configuredThinking } = loadReviewerConfig(defaultSettingsPath());
  function reloadReviewerConfig() {
    ({ enabled, model: configuredModel, thinking: configuredThinking } = loadReviewerConfig(defaultSettingsPath()));
  }
  let unwatchSettings: (() => void) | undefined;
  let unwatchTerminalInput: (() => void) | undefined;
  let latestModelRegistry: ModelRegistry | undefined;
  let latestUiCtx: ExtensionContext | undefined;
  let reviewWidgetExpanded = false;
  let reviewShortcutRegistered = false;
  let cachedSkills: SkillSummary[] | undefined;
  let isShuttingDown = false;
  let sessionGeneration = 0;
  const activeReviewEntries = new Map<symbol, ActiveReviewEntry>();
  let nextReviewLabel = 0;

  function rememberUiCtx(ctx: ExtensionContext) {
    if (ctx.hasUI) latestUiCtx = ctx;
  }

  function isLiteLlmRouterModel(modelSpec: string | undefined, registry: ModelRegistry | undefined): boolean {
    if (!modelSpec) return false;
    if (shortModelLabel(modelSpec) === "auto") return true;
    const slash = modelSpec.indexOf("/");
    if (slash === -1 || !registry) return false;
    const provider = modelSpec.slice(0, slash);
    const id = modelSpec.slice(slash + 1);
    const found = registry.find(provider, id);
    return Boolean(found?.api?.startsWith("litellm-router:"));
  }

  function formatUsageModel(result: ReviewRunResult): string | undefined {
    const requested = result.requestedModel;
    const resolved = result.model;
    if (requested && resolved && shortModelLabel(requested) !== shortModelLabel(resolved)) {
      return formatReviewModelDisplay(requested, resolved);
    }
    return resolved ?? requested;
  }

  let activeInspectorDone: (() => void) | undefined;
  let activeInspectorUpdate: (() => void) | undefined;
  let isInspectorOpening = false;

  async function toggleReviewInspector(ctx?: ExtensionContext): Promise<void> {
    if (activeInspectorDone) {
      activeInspectorDone();
      return;
    }
    const targetCtx = ctx?.hasUI ? ctx : latestUiCtx;
    if (targetCtx) await openReviewInspector(targetCtx);
  }

  async function openReviewInspector(ctx: ExtensionContext): Promise<void> {
    rememberUiCtx(ctx);
    const targetCtx = ctx.hasUI ? ctx : latestUiCtx;
    if (!targetCtx?.hasUI || isShuttingDown) return;

    if (activeReviewEntries.size === 0) {
      targetCtx.ui.notify("No active reviews to inspect.", "info");
      return;
    }

    if (activeInspectorDone || isInspectorOpening) {
      activeInspectorDone?.();
      return;
    }

    if (typeof targetCtx.ui?.custom !== "function") {
      targetCtx.ui.notify("Custom UI is not supported in this environment.", "warning");
      return;
    }

    isInspectorOpening = true;
    let ownDone: (() => void) | undefined;
    let ownUpdate: (() => void) | undefined;

    try {
      await targetCtx.ui.custom<void>(
        (tui, theme, keybindings, done) => {
          let scrollOffset = 0;
          let currentMaxScroll = 0;
          let cachedWidth: number | undefined;
          let cachedRows: number | undefined;
          let cachedLines: string[] | undefined;

          const invalidate = () => {
            cachedWidth = undefined;
            cachedRows = undefined;
            cachedLines = undefined;
          };

          const onDone = () => {
            done();
          };

          const onUpdate = () => {
            invalidate();
            tui.requestRender();
          };

          ownDone = onDone;
          ownUpdate = onUpdate;
          activeInspectorDone = onDone;
          activeInspectorUpdate = onUpdate;

          return {
            render(width: number): string[] {
              const totalRows =
                (tui as unknown as { terminal?: { rows?: number } }).terminal?.rows ||
                process.stdout.rows ||
                24;

              if (cachedLines && cachedWidth === width && cachedRows === totalRows) return cachedLines;
              cachedWidth = width;
              cachedRows = totalRows;

              const entries = [...activeReviewEntries.values()];
              const entry = entries.length > 0 ? entries[entries.length - 1] : undefined;

              const result = formatReviewInspectorLines({
                width,
                totalRows,
                entry,
                scrollOffset,
                theme,
                measureWidth: visibleWidth,
                truncate: truncateToWidth,
              });

              currentMaxScroll = result.maxScroll;
              scrollOffset = result.effectiveScroll;
              cachedLines = result.lines;
              return cachedLines;
            },

            handleInput(data: string): void {
              if (
                data === "\x1b" ||
                data === "q" ||
                data === "Q" ||
                isInspectorToggleKey(data) ||
                keybindings.matches(data, "tui.select.cancel")
              ) {
                done();
                return;
              }

              if (data === "c" || data === "C") {
                const count = abortAllActiveReviews(true);
                if (targetCtx.hasUI && count > 0) {
                  targetCtx.ui.notify(
                    count === 1 ? "Cancelled active review." : `Cancelled ${count} active reviews.`,
                    "info",
                  );
                }
                done();
                return;
              }

              if (data === "\x1b[A" || data === "k" || keybindings.matches(data, "tui.select.up")) {
                scrollOffset = Math.max(0, scrollOffset - 1);
                invalidate();
                tui.requestRender();
                return;
              }
              if (data === "\x1b[B" || data === "j" || keybindings.matches(data, "tui.select.down")) {
                scrollOffset = Math.min(currentMaxScroll, scrollOffset + 1);
                invalidate();
                tui.requestRender();
                return;
              }
              if (data === "\x1b[5~" || data === "\x02") {
                scrollOffset = Math.max(0, scrollOffset - 10);
                invalidate();
                tui.requestRender();
                return;
              }
              if (data === "\x1b[6~" || data === "\x06") {
                scrollOffset = Math.min(currentMaxScroll, scrollOffset + 10);
                invalidate();
                tui.requestRender();
                return;
              }
              if (data === "g") {
                scrollOffset = 0;
                invalidate();
                tui.requestRender();
                return;
              }
              if (data === "G") {
                scrollOffset = currentMaxScroll;
                invalidate();
                tui.requestRender();
                return;
              }
            },

            invalidate,

            dispose() {
              if (activeInspectorDone === ownDone) activeInspectorDone = undefined;
              if (activeInspectorUpdate === ownUpdate) activeInspectorUpdate = undefined;
            },
          };
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: "top-left",
            width: "100%",
            maxHeight: "100%",
            row: 0,
            col: 0,
            margin: 0,
          },
        },
      );
    } finally {
      isInspectorOpening = false;
      if (activeInspectorDone === ownDone) activeInspectorDone = undefined;
      if (activeInspectorUpdate === ownUpdate) activeInspectorUpdate = undefined;
    }
  }

  function updateStatus(ctx?: ExtensionContext) {
    if (ctx) rememberUiCtx(ctx);
    const targetCtx = ctx?.hasUI ? ctx : latestUiCtx;
    if (!targetCtx?.hasUI || isShuttingDown) return;
    const activeInfo: ActiveReviewStatusInfo[] = [...activeReviewEntries.values()].map((entry) => ({
      requestedModel: entry.requestedModel,
      resolvedModel: entry.resolvedModel,
      isRouterModel: entry.isRouterModel,
    }));
    targetCtx.ui.setStatus(
      "reviewer",
      !enabled && activeReviewEntries.size === 0
        ? formatToggleStatus(targetCtx.ui.theme, "Reviewer", false)
        : formatReviewerStatusPill(targetCtx.ui.theme, configuredModel, activeReviewEntries.size, activeInfo, configuredThinking),
    );
  }

  function updateWidget(ctx?: ExtensionContext) {
    if (ctx) rememberUiCtx(ctx);
    const targetCtx = ctx?.hasUI ? ctx : latestUiCtx;
    if (!targetCtx?.hasUI || isShuttingDown) return;
    const commandReviews = [...activeReviewEntries.values()].filter((entry) => entry.source === "command");
    if (commandReviews.length === 0) {
      targetCtx.ui.setWidget("reviewer", undefined);
      return;
    }
    const t = targetCtx.ui.theme;
    const lines: string[] = [];
    const perEntryBudget = Math.max(1, Math.floor(REVIEW_WIDGET_EXPAND_LINES / commandReviews.length));
    const inspectHint = unwatchTerminalInput ? " · ctrl+r inspect" : "";
    const expandHint = reviewShortcutRegistered
      ? ` · ctrl+shift+r ${reviewWidgetExpanded ? "collapse" : "expand"}`
      : "";
    const hint = `${inspectHint}${expandHint}`;
    for (const [index, entry] of commandReviews.entries()) {
      const modelDisplay = formatReviewModelDisplay(
        entry.requestedModel,
        entry.resolvedModel,
        entry.isRouterModel,
      );
      const arrowIdx = modelDisplay.indexOf(" → ");
      const styledModel =
        arrowIdx !== -1
          ? `${t.fg("accent", modelDisplay.slice(0, arrowIdx))}${t.fg("dim", " → ")}${t.fg("text", modelDisplay.slice(arrowIdx + 3))}`
          : modelDisplay === "auto"
            ? t.fg("accent", "auto")
            : t.fg("text", modelDisplay);
      const metaParts = [styledModel];
      if (entry.skillName) metaParts.push(t.fg("muted", `skill: ${entry.skillName}`));
      if (entry.turns > 0) metaParts.push(t.fg("dim", `turn ${entry.turns}`));
      const meta = metaParts.join(t.fg("dim", " · "));
      lines.push(
        `${t.fg("warning", "◉")} ${t.fg("toolTitle", t.bold("Reviewer"))} ${t.fg("dim", "(")}${meta}${t.fg("dim", ")")} ${t.fg("muted", "reviewing")} ${t.fg("accent", entry.targetSummary)} ${t.fg("dim", `· /review cancel${index === 0 ? hint : ""}`)}`,
      );
      if (entry.activity) {
        lines.push(`  ${t.fg("dim", "↳")} ${t.fg("muted", entry.activity)}`);
      }
      if (reviewWidgetExpanded && entry.outputText) {
        const tail = formatReviewWidgetTail(entry.outputText, perEntryBudget, REVIEW_WIDGET_LINE_MAX_WIDTH);
        if (tail.length > 0) {
          lines.push(t.fg("dim", "  ┄ latest reviewer message ┄"));
          for (const line of tail) lines.push(`  ${t.fg("muted", line)}`);
        }
      }
    }
    targetCtx.ui.setWidget("reviewer", lines, { placement: "belowEditor" });
  }

  function abortAllActiveReviews(markCancelledByUser: boolean): number {
    const count = activeReviewEntries.size;
    for (const entry of activeReviewEntries.values()) {
      if (markCancelledByUser) entry.cancelledByUser = true;
      entry.controller.abort();
    }
    activeInspectorUpdate?.();
    return count;
  }

  function resolveEffectiveModel(ctx: ExtensionContext): { model?: string; inheritsSessionModel: boolean } {
    if (configuredModel) {
      return { model: configuredModel, inheritsSessionModel: false };
    }
    if (ctx.model) {
      return { model: `${ctx.model.provider}/${ctx.model.id}`, inheritsSessionModel: true };
    }
    return { model: undefined, inheritsSessionModel: true };
  }

  function refreshSkillsFromCommandCtx(ctx: ExtensionCommandContext): SkillSummary[] {
    try {
      const promptSkills = ctx.getSystemPromptOptions().skills ?? [];
      cachedSkills = promptSkills.map(toSkillSummary);
      return cachedSkills;
    } catch {
      return cachedSkills ?? [];
    }
  }

  function currentReviewSkill(skills: readonly SkillSummary[] | undefined): SkillSummary | undefined {
    if (!skills || skills.length === 0) return undefined;
    return findCodeReviewSkill(skills);
  }

  /** Most recent running review, or the one with the given label. */
  function findReviewToSteer(label?: number): ActiveReviewEntry | undefined {
    const entries = [...activeReviewEntries.values()];
    if (label === undefined) return entries[entries.length - 1];
    return entries.find((entry) => entry.label === label);
  }

  async function runReview(params: {
    source: "command" | "tool";
    target: string;
    focus?: string;
    cwd: string;
    ctx: ExtensionContext;
    skills: readonly SkillSummary[] | undefined;
    signal?: AbortSignal;
    onUpdate?: (result: ReviewRunResult) => void;
  }): Promise<{ result: ReviewRunResult; cancelledByUser: boolean }> {
    rememberUiCtx(params.ctx);
    const { model, inheritsSessionModel } = resolveEffectiveModel(params.ctx);
    const reviewSkill = currentReviewSkill(params.skills);
    const isRouterModel = isLiteLlmRouterModel(model, params.ctx.modelRegistry);

    const controller = new AbortController();
    const id = Symbol("review");
    const entry: ActiveReviewEntry = {
      id,
      label: ++nextReviewLabel,
      source: params.source,
      target: params.target,
      targetSummary: params.target,
      requestedModel: model,
      resolvedModel: model,
      isRouterModel,
      skillName: reviewSkill?.name,
      turns: 0,
      controller,
      cancelledByUser: false,
    };
    activeReviewEntries.set(id, entry);

    const onExternalAbort = () => controller.abort();
    if (params.signal) {
      if (params.signal.aborted) controller.abort();
      else params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    updateStatus(params.ctx);
    if (params.source === "command") {
      updateWidget(params.ctx);
    }

    try {
      const result = await runReviewSubagent({
        target: params.target,
        focus: params.focus,
        basePrompt: FALLBACK_REVIEWER_PROMPT,
        reviewSkill,
        cwd: params.cwd,
        model,
        // A configured level wins; otherwise a review on the session model follows the session level.
        thinkingLevel: configuredThinking ?? (inheritsSessionModel ? params.ctx.thinkingLevel : undefined),
        agentDir: getAgentDir(),
        forwardedArgs,
        signal: controller.signal,
        onSpawn: (handle) => {
          entry.steer = handle.steer;
        },
        onUpdate: (snapshot) => {
          const prevResolved = entry.resolvedModel;
          entry.targetSummary = snapshot.targetSummary;
          entry.resolvedModel = snapshot.model;
          entry.turns = snapshot.usage.turns;
          entry.activity = getLatestToolCallSummary(snapshot.messages);
          entry.outputText = snapshot.output;
          entry.messages = snapshot.messages;
          entry.status = snapshot.status;
          entry.durationMs = snapshot.durationMs;
          if (entry.resolvedModel !== prevResolved) {
            updateStatus(params.ctx);
          }
          if (params.source === "command") {
            updateWidget(params.ctx);
          }
          activeInspectorUpdate?.();
          params.onUpdate?.(snapshot);
        },
      });
      return { result, cancelledByUser: entry.cancelledByUser };
    } finally {
      activeReviewEntries.delete(id);
      if (params.signal) params.signal.removeEventListener("abort", onExternalAbort);
      updateStatus(params.ctx);
      if (params.source === "command") {
        updateWidget(params.ctx);
      }
      activeInspectorUpdate?.();
    }
  }

  try {
    if (pi.registerShortcut) {
      pi.registerShortcut("ctrl+shift+r", {
        description: "Expand or collapse the latest reviewer message",
        handler: (ctx: ExtensionContext) => {
          const hasCommandReview = [...activeReviewEntries.values()].some((entry) => entry.source === "command");
          if (!hasCommandReview) return;
          reviewWidgetExpanded = !reviewWidgetExpanded;
          updateWidget(ctx);
        },
      });
      reviewShortcutRegistered = true;
    }
  } catch {}

  pi.on("session_start", (event, ctx) => {
    isShuttingDown = false;
    reviewWidgetExpanded = false;
    rememberUiCtx(ctx);
    if (event.reason && event.reason !== "startup") {
      sessionGeneration += 1;
      abortAllActiveReviews(false);
    }
    reloadReviewerConfig();
    latestModelRegistry = ctx.modelRegistry;
    updateStatus(ctx);
    updateWidget(ctx);
    unwatchTerminalInput?.();
    unwatchTerminalInput = undefined;
    if (ctx.hasUI && typeof ctx.ui?.onTerminalInput === "function") {
      const maybeUnsub = ctx.ui.onTerminalInput((data) => {
        if (activeReviewEntries.size > 0 || activeInspectorDone) {
          if (isInspectorToggleKey(data)) {
            void toggleReviewInspector(ctx).catch(() => {});
            return { consume: true };
          }
        }
        return undefined;
      });
      if (typeof maybeUnsub === "function") {
        unwatchTerminalInput = maybeUnsub;
      }
    }
    for (const warning of settingWarnings(["reviewer"])) {
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
    }
    // Follow toggle and model changes made from another Pi window.
    unwatchSettings?.();
    unwatchSettings = watchSettings(({ keys }) => {
      if (!keys.includes("reviewer")) return;
      reloadReviewerConfig();
      updateStatus(ctx);
    });
  });

  pi.on("before_agent_start", (event, ctx) => {
    rememberUiCtx(ctx);
    latestModelRegistry = ctx.modelRegistry;
    if (Array.isArray(event.systemPromptOptions?.skills)) {
      cachedSkills = event.systemPromptOptions.skills.map(toSkillSummary);
    }
    updateStatus(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    rememberUiCtx(ctx);
    latestModelRegistry = ctx.modelRegistry;
    updateStatus(ctx);
  });

  pi.on("session_shutdown", () => {
    isShuttingDown = true;
    unwatchSettings?.();
    unwatchSettings = undefined;
    unwatchTerminalInput?.();
    unwatchTerminalInput = undefined;
    activeInspectorDone?.();
    abortAllActiveReviews(false);
    activeReviewEntries.clear();
  });

  // Patch tool_result error state when the reviewer subagent fails or aborts.
  pi.on("tool_result", (event) => {
    if (event.toolName !== "review") return;
    const details = event.details as ReviewDetails | undefined;
    if (details?.isError) return { isError: true };
  });

  pi.registerMessageRenderer<ReviewDetails>(REVIEW_MESSAGE_TYPE, (message, { expanded, outputPad }, theme) => {
    const details = message.details;
    const result = details?.result;
    const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));

    if (!result) {
      const content = typeof message.content === "string" ? message.content : "(no review output)";
      box.addChild(new Markdown(content, 0, 0, getMarkdownTheme()));
      return box;
    }

    const isError = isFailedReview(result);
    const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
    const headerParts = [
      `${icon} ${theme.fg("toolTitle", theme.bold("Review"))} ${theme.fg("accent", result.targetSummary)}`,
    ];
    if (result.skillName) {
      headerParts.push(theme.fg("muted", `[skill: ${result.skillName}]`));
    }
    const usageLine = formatReviewUsage(result.usage, formatUsageModel(result));
    if (usageLine) {
      headerParts.push(theme.fg("dim", `(${usageLine})`));
    }

    const container = new Container();
    container.addChild(new Text(headerParts.join(" "), 0, 0));

    const bodyText = isError
      ? buildReviewFailureText(result)
      : result.output || (typeof message.content === "string" ? message.content : "(no output)");

    container.addChild(new Spacer(1));
    if (isError) {
      container.addChild(new Text(theme.fg("error", bodyText), 0, 0));
    } else if (expanded || bodyText.split("\n").length <= 40) {
      container.addChild(new Markdown(bodyText, 0, 0, getMarkdownTheme()));
    } else {
      const lines = bodyText.split("\n");
      const preview = `${lines.slice(0, 40).join("\n")}\n\n… (${lines.length - 40} more lines — expand to view full review)`;
      container.addChild(new Markdown(preview, 0, 0, getMarkdownTheme()));
    }

    box.addChild(container);
    return box;
  });

  pi.registerCommand("review", {
    description: "Launch a review or configure Reviewer: on|off, model, status",
    getArgumentCompletions: (prefix) => buildReviewCompletions(prefix, () => {
      const registry = latestModelRegistry;
      if (!registry) return [];
      const available = registry.getAvailable();
      return available.length > 0 ? available : registry.getAll();
    }),

    handler: async (args, ctx) => {
      latestModelRegistry = ctx.modelRegistry;
      const skills = refreshSkillsFromCommandCtx(ctx);
      const action = parseReviewCommand(args);

      if (action.type === "help") {
        ctx.ui.notify(renderHelpText(), "info");
        return;
      }

      if (action.type === "view") {
        await openReviewInspector(ctx);
        return;
      }

      if (action.type === "cancel") {
        const count = abortAllActiveReviews(true);
        if (count === 0) {
          ctx.ui.notify("No active reviews to cancel.", "info");
        } else {
          ctx.ui.notify(count === 1 ? "Cancelled active review." : `Cancelled ${count} active reviews.`, "info");
        }
        return;
      }

      if (action.type === "toggle") {
        try {
          saveReviewerEnabled(defaultSettingsPath(), action.enabled);
        } catch (error) {
          ctx.ui.notify(`Failed to update Reviewer: ${error instanceof Error ? error.message : String(error)}`, "error");
          return;
        }
        enabled = action.enabled;
        updateStatus(ctx);
        ctx.ui.notify(`Reviewer ${enabled ? "on" : "off"}.`, "info");
        return;
      }

      if (action.type === "status") {
        const { model, inheritsSessionModel } = resolveEffectiveModel(ctx);
        const skill = currentReviewSkill(skills);
        const thinkingInfo = configuredThinking
          ? `${configuredThinking} (persisted in settings.json)`
          : inheritsSessionModel
            ? "(session level)"
            : "(model default)";
        const modelInfo = configuredModel
          ? `${configuredModel} (persisted in settings.json)`
          : model
            ? `${model} (inheriting active session model)`
            : "(no model configured)";
        const skillInfo = skill ? `${skill.name} (${skill.filePath})` : "none (using extensions/reviewer.md)";
        ctx.ui.notify(
          `Reviewer: ${enabled ? "on" : "off"}\nReviewer model: ${modelInfo}\nReviewer thinking: ${thinkingInfo}\nReview skill: ${skillInfo}`,
          "info",
        );
        return;
      }

      if (action.type === "thinking-invalid") {
        ctx.ui.notify(action.error, "warning");
        return;
      }
      // What an unset level means: a pinned model uses its own default, otherwise the session level.
      const thinkingDefaultLabel = () => (configuredModel ? "model default" : "session level");
      const applyThinkingSelection = (level: ThinkingLevelSetting | undefined) => {
        try {
          savePersistedReviewerThinking(defaultSettingsPath(), level);
        } catch (error) {
          ctx.ui.notify(
            `Failed to save reviewer thinking: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }
        configuredThinking = level;
        ctx.ui.notify(
          level
            ? `Reviewer thinking set to ${level} (persisted in settings.json).`
            : `Reviewer thinking reset to ${thinkingDefaultLabel()}.`,
          "info",
        );
      };
      if (action.type === "thinking-set") {
        applyThinkingSelection(action.level);
        return;
      }
      if (action.type === "thinking-interactive") {
        if (!ctx.hasUI) {
          ctx.ui.notify(`Reviewer thinking: ${configuredThinking ?? thinkingDefaultLabel()}`, "info");
          return;
        }
        const picked = await selectThinkingLevel(ctx, {
          title: "Select reviewer thinking level",
          current: configuredThinking,
          clearLabel: thinkingDefaultLabel(),
        });
        if (picked.cancelled) return;
        applyThinkingSelection(picked.level);
        return;
      }
      if (action.type === "model-clear") {
        try {
          savePersistedReviewerModel(defaultSettingsPath(), undefined);
        } catch (error) {
          ctx.ui.notify(
            `Failed to update settings.json: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }
        configuredModel = undefined;
        updateStatus(ctx);
        ctx.ui.notify("Reviewer model cleared. Reviews will use the active session model.", "info");
        return;
      }

      const applyModelSelection = (spec: string | undefined, authConfigured: boolean) => {
        try {
          savePersistedReviewerModel(defaultSettingsPath(), spec);
        } catch (error) {
          ctx.ui.notify(
            `Failed to save reviewer model: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }
        configuredModel = spec;
        updateStatus(ctx);
        if (!spec) {
          ctx.ui.notify("Reviewer model reset to active session model.", "info");
        } else if (!authConfigured) {
          const provider = spec.split("/")[0];
          ctx.ui.notify(
            `Reviewer model set to ${spec} (persisted in settings.json), but authentication is not currently configured for provider "${provider}".`,
            "warning",
          );
        } else {
          ctx.ui.notify(`Reviewer model set to ${spec} (persisted in settings.json).`, "info");
        }
      };

      if (action.type === "model-interactive") {
        if (!ctx.hasUI) {
          const current = configuredModel ?? "(inheriting active session model)";
          ctx.ui.notify(`Reviewer model: ${current}`, "info");
          return;
        }
        const picked = await selectReviewerModel(ctx, configuredModel);
        if (picked.cancelled) return;
        applyModelSelection(picked.spec, picked.authConfigured);
        return;
      }

      if (action.type === "model-set") {
        const resolved = resolveReviewerModelSpec(
          action.spec,
          ctx.modelRegistry.getAvailable(),
          ctx.modelRegistry.getAll(),
        );
        if (resolved.ok) {
          applyModelSelection(resolved.spec, resolved.authConfigured);
          return;
        }
        if (ctx.hasUI) {
          const picked = await selectReviewerModel(ctx, configuredModel, action.spec);
          if (picked.cancelled) return;
          applyModelSelection(picked.spec, picked.authConfigured);
          return;
        }
        ctx.ui.notify(resolved.error, "error");
        return;
      }

      if (!enabled) {
        ctx.ui.notify(REVIEWER_DISABLED, "warning");
        return;
      }
      let target: string;
      if (action.type === "interactive") {
        if (!ctx.hasUI) {
          ctx.ui.notify("Specify what to review, e.g. /review staged, /review pr 123, or /review help.", "warning");
          return;
        }
        const choice = await ctx.ui.select(
          "What should the reviewer review?",
          INTERACTIVE_TARGET_PRESETS.map((p) => p.label),
        );
        if (!choice) return;
        const preset = INTERACTIVE_TARGET_PRESETS.find((p) => p.label === choice);
        if (!preset) return;
        if (preset.target === "__custom__") {
          const custom = await ctx.ui.input(
            "What should the reviewer review?",
            "e.g. pr 42, staged focus on auth, src/router.ts...",
          );
          if (!custom?.trim()) return;
          target = custom.trim();
        } else {
          target = preset.target;
        }
      } else {
        target = action.target;
      }

      // The settings watcher can run while the interactive picker is open.
      if (!enabled) {
        ctx.ui.notify(REVIEWER_DISABLED, "warning");
        return;
      }
      const launchGeneration = sessionGeneration;
      const reviewTask = (async () => {
        let result: ReviewRunResult;
        let cancelledByUser = false;
        try {
          const outcome = await runReview({
            source: "command",
            target,
            cwd: ctx.cwd,
            ctx,
            skills,
          });
          result = outcome.result;
          cancelledByUser = outcome.cancelledByUser;
        } catch (error) {
          if (isShuttingDown || sessionGeneration !== launchGeneration) return;
          ctx.ui.notify(
            `Reviewer failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }

        if (isShuttingDown || sessionGeneration !== launchGeneration) {
          return;
        }

        if (cancelledByUser && result.status === "aborted") {
          return;
        }

        const isError = isFailedReview(result);
        const contentText = isError
          ? `Code review failed for "${result.targetSummary}":\n\n${buildReviewFailureText(result)}`
          : `Code review (${result.targetSummary}${result.model ? ` · ${result.model}` : ""}${result.skillName ? ` · skill: ${result.skillName}` : ""}):\n\n${result.output || "(no output)"}`;

        pi.sendMessage<ReviewDetails>(
          {
            customType: REVIEW_MESSAGE_TYPE,
            content: contentText,
            display: true,
            details: { result, isError },
          },
          { triggerTurn: false },
        );

        if (isError) {
          ctx.ui.notify(result.errorMessage ?? "Reviewer subagent failed.", "error");
        }
      })();

      if (ctx.hasUI) {
        // Return immediately so the user can keep chatting while the review runs in the background.
        void reviewTask;
        return;
      }

      // Non-interactive print mode exits as soon as the command handler returns.
      await reviewTask;
    },
  });

  pi.registerTool({
    name: "review",
    label: "Review",
    description: [
      "Launch an independent code reviewer subagent (using the user's configured reviewer model) to review changes, PRs, commits, or files.",
      "This call returns immediately: the reviewer runs asynchronously and its findings arrive later as a follow-up message that starts your next turn. Do not sleep, poll or re-call this tool to wait for the review; end your turn and the findings will come to you.",
      "If a code-review skill is installed in the session, the reviewer automatically follows that skill.",
      "Use this to get an independent review of your work before finishing significant changes or whenever a review is requested.",
    ].join(" "),
    promptSnippet: "Launch an independent code reviewer subagent to review changes, PRs, commits, or files",
    promptGuidelines: [
      "Use the `review` tool to have the configured reviewer subagent inspect your work (e.g., target: 'uncommitted', 'staged', 'branch', 'pr 123', or specific files/changes).",
      "Provide concise context or specific concerns in `focus` when helpful.",
      "Reviewing is asynchronous: once the `review` call returns, there is nothing to wait for in this turn. Do not sleep, poll or re-call the tool to check on it; end your turn and the findings arrive as a follow-up message that starts your next turn.",
      "Only use `steer` to redirect a review that is already running, not to check whether it finished.",
    ],
    parameters: ReviewToolParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      latestModelRegistry = ctx.modelRegistry;

      // Steering an in-flight review never starts a new one.
      const steerText = params.steer?.trim();
      if (steerText) {
        const running = findReviewToSteer(params.reviewId);
        if (!running || !running.steer) {
          return {
            content: [{ type: "text", text: "No review is currently running, so there is nothing to steer." }],
            details: { isError: true } as ReviewDetails,
          };
        }
        const delivered = running.steer(steerText);
        return {
          content: [
            {
              type: "text",
              text: delivered
                ? `Steering message delivered to review ${running.label} (${running.targetSummary}). It applies before the reviewer's next model call.`
                : `Review ${running.label} already finished; the steering message was not delivered.`,
            },
          ],
          details: { isError: !delivered } as ReviewDetails,
        };
      }

      if (!enabled) {
        return {
          content: [{ type: "text", text: REVIEWER_DISABLED }],
          details: { isError: true },
        };
      }
      const effectiveCwd = resolve(ctx.cwd, params.cwd ?? ".");
      const requestedTarget = params.target;

      // The review runs detached from this tool call. In interactive sessions the
      // turn ends immediately and the findings are posted as a message that starts
      // the next turn; print/RPC sessions exit when the turn ends, so there the
      // tool waits for the result instead.
      const reviewTask = (async () => {
        const { result } = await runReview({
          source: "tool",
          target: requestedTarget,
          focus: params.focus,
          cwd: effectiveCwd,
          ctx,
          skills: cachedSkills,
          signal,
          onUpdate: (snapshot) => {
            const activity = getLatestToolCallSummary(snapshot.messages);
            const progressText =
              snapshot.output || (activity ? `(reviewing: ${activity})` : "(reviewer subagent running...)");
            onUpdate?.({
              content: [{ type: "text", text: progressText }],
              details: { result: snapshot, isError: false } satisfies ReviewDetails,
            });
          },
        });

        const isError = isFailedReview(result);
        const rawText = isError ? buildReviewFailureText(result) : result.output || "(no output)";
        const finalText = truncateModelOutput(rawText);

        // Deliver the findings as a message that starts the main agent's next
        // turn; the review tool call already returned long before this.
        pi.sendMessage<ReviewDetails>(
          {
            customType: REVIEW_MESSAGE_TYPE,
            content: `Code review (${result.targetSummary}${result.model ? ` · ${result.model}` : ""}${result.skillName ? ` · skill: ${result.skillName}` : ""}):\n\n${finalText}`,
            display: true,
            details: { result, isError },
          },
          { triggerTurn: true },
        );

        if (isError && ctx.hasUI) {
          ctx.ui.notify(result.errorMessage ?? "Reviewer subagent failed.", "error");
        }

        return { result, isError, finalText };
      })();

      if (ctx.hasUI) {
        void reviewTask.catch(() => {});
        return {
          content: [
            {
              type: "text",
              text: "Review started in the background and is still running. Do not sleep, poll or call `review` again to check on it: there is no result to fetch yet. End your turn (or continue unrelated work); the findings will arrive as a follow-up message that starts your next turn.",
            },
          ],
          details: {} as ReviewDetails,
        };
      }

      const { result, isError, finalText } = await reviewTask;
      return {
        content: [{ type: "text", text: finalText }],
        details: { result, isError } satisfies ReviewDetails,
      };
    },

    renderCall(args, theme) {
      const targetPreview =
        args.target && args.target.length > 70 ? `${args.target.slice(0, 70)}…` : args.target || "...";
      const modelLabel = shortModelLabel(configuredModel);
      let text =
        theme.fg("toolTitle", theme.bold("review ")) +
        theme.fg("accent", targetPreview) +
        theme.fg("muted", ` [${modelLabel}]`);
      if (args.focus) {
        const focusPreview = args.focus.length > 60 ? `${args.focus.slice(0, 60)}…` : args.focus;
        text += `\n  ${theme.fg("dim", `focus: ${focusPreview}`)}`;
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme) {
      const details = result.details as ReviewDetails | undefined;
      if (!details?.result) {
        const first = result.content[0];
        return new Text(first?.type === "text" ? first.text : "(no output)", 0, 0);
      }

      const r = details.result;
      const isRunning = r.status === "pending" || r.status === "running";
      const isError = isFailedReview(r);
      const icon = isRunning
        ? theme.fg("warning", "⏳")
        : isError
          ? theme.fg("error", "✗")
          : theme.fg("success", "✓");

      const headerParts = [`${icon} ${theme.fg("toolTitle", theme.bold("review"))} ${theme.fg("accent", r.targetSummary)}`];
      if (r.skillName) {
        headerParts.push(theme.fg("muted", `[skill: ${r.skillName}]`));
      }
      const usageLine = formatReviewUsage(r.usage, formatUsageModel(r));
      if (usageLine) {
        headerParts.push(theme.fg("dim", `(${usageLine})`));
      }

      const container = new Container();
      container.addChild(new Text(headerParts.join(" "), 0, 0));

      if (isRunning) {
        const activity = getLatestToolCallSummary(r.messages);
        if (activity) {
          container.addChild(new Text(theme.fg("muted", `  → ${activity}`), 0, 0));
        }
        return container;
      }

      if (isError) {
        container.addChild(new Spacer(1));
        container.addChild(new Text(theme.fg("error", buildReviewFailureText(r)), 0, 0));
        return container;
      }

      const output = r.output || "(no output)";
      container.addChild(new Spacer(1));
      if (expanded) {
        container.addChild(new Markdown(output, 0, 0, getMarkdownTheme()));
      } else {
        const lines = output.split("\n");
        const preview =
          lines.length > 20
            ? `${lines.slice(0, 20).join("\n")}\n\n… (${lines.length - 20} more lines — expand to view full review)`
            : output;
        container.addChild(new Markdown(preview, 0, 0, getMarkdownTheme()));
      }
      return container;
    },
  });
}
