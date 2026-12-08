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
 * The configured reviewer model is persisted across sessions in
 * `~/.pi/agent/settings.json` under `"reviewer": { "model": "<provider>/<id>" }`.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  DynamicBorder,
  getAgentDir,
  getMarkdownTheme,
  keyHint,
  rawKeyHint,
  truncateHead,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ModelRegistry,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Container,
  fuzzyFilter,
  getSelectPageIndex,
  Input,
  Markdown,
  Spacer,
  Text,
  type Focusable,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  buildReviewFailureText,
  extractForwardedExtensionArgs,
  findCodeReviewSkill,
  formatReviewerStatus,
  formatReviewModelDisplay,
  formatReviewUsage,
  getLatestToolCallSummary,
  loadPersistedReviewerModel,
  parseReviewCommand,
  resolveReviewerModelSpec,
  REVIEWER_SUBAGENT_ENV,
  runReviewSubagent,
  savePersistedReviewerModel,
  shortModelLabel,
  type ActiveReviewStatusInfo,
  type ReviewRunResult,
  type SkillSummary,
} from "./lib/reviewer.ts";
import { formatReviewerStatusPill } from "./lib/status-ui.ts";

const SETTINGS_FILE = "settings.json";
const REVIEW_MESSAGE_TYPE = "reviewer-result";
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

const COMMAND_COMPLETIONS = [
  { value: "staged", label: "staged", description: "Review staged git changes" },
  { value: "unstaged", label: "unstaged", description: "Review unstaged working tree changes" },
  { value: "uncommitted", label: "uncommitted", description: "Review all uncommitted changes" },
  { value: "diff", label: "diff", description: "Review all uncommitted changes" },
  { value: "pr", label: "pr", description: "Review a pull request (current branch or PR #/URL)" },
  { value: "branch", label: "branch", description: "Review current branch diff against base branch" },
  { value: "commit", label: "commit", description: "Review a commit or commit range" },
  { value: "model", label: "model", description: "Configure or view the reviewer model" },
  { value: "cancel", label: "cancel", description: "Cancel active background review(s)" },
  { value: "status", label: "status", description: "Show reviewer model and active review skill" },
  { value: "help", label: "help", description: "Show /review usage" },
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
});

function settingsPath(): string {
  return join(getAgentDir(), SETTINGS_FILE);
}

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

interface SelectableModelItem {
  spec: string | undefined;
  id: string;
  provider?: string;
  name?: string;
  authConfigured: boolean;
  searchText: string;
}

type ReviewerModelPick = { cancelled: true } | { cancelled: false; spec: string | undefined; authConfigured: boolean };

function buildSelectableModelItems(
  registry: ModelRegistry,
  currentSpec: string | undefined,
): SelectableModelItem[] {
  const available = registry.getAvailable();
  const availableSet = new Set(available.map((m) => `${m.provider}/${m.id}`));
  const pool = available.length > 0 ? available : registry.getAll();

  const modelItems: SelectableModelItem[] = pool.map((m) => {
    const spec = `${m.provider}/${m.id}`;
    const distinctName = m.name && m.name !== m.id ? m.name : undefined;
    return {
      spec,
      id: m.id,
      provider: m.provider,
      name: distinctName,
      authConfigured: availableSet.has(spec),
      searchText: `${m.id} ${m.provider} ${spec} ${distinctName ?? ""}`.trim(),
    };
  });

  modelItems.sort((a, b) => {
    if (a.spec === currentSpec && b.spec !== currentSpec) return -1;
    if (a.spec !== currentSpec && b.spec === currentSpec) return 1;
    const provCmp = (a.provider ?? "").localeCompare(b.provider ?? "");
    if (provCmp !== 0) return provCmp;
    return a.id.localeCompare(b.id);
  });

  const sessionDefaultItem: SelectableModelItem = {
    spec: undefined,
    id: "(Use session default)",
    authConfigured: true,
    searchText: "default session inherit reset clear",
  };

  return [sessionDefaultItem, ...modelItems];
}

async function selectReviewerModel(
  ctx: ExtensionCommandContext,
  currentSpec: string | undefined,
  initialQuery = "",
): Promise<ReviewerModelPick> {
  const items = buildSelectableModelItems(ctx.modelRegistry, currentSpec);

  if (ctx.mode !== "tui") {
    const filtered = initialQuery.trim()
      ? fuzzyFilter(items, initialQuery.trim(), (item) => item.searchText)
      : items;
    const list = filtered.length > 0 ? filtered : items;
    const optionMap = new Map<string, SelectableModelItem>();
    const labels: string[] = [];
    for (const item of list) {
      const base = item.spec ?? item.id;
      const label = item.spec === currentSpec ? `${base} (current)` : base;
      optionMap.set(label, item);
      labels.push(label);
    }
    const chosen = await ctx.ui.select("Select reviewer model", labels);
    if (!chosen) return { cancelled: true };
    const item = optionMap.get(chosen);
    if (!item) return { cancelled: true };
    return { cancelled: false, spec: item.spec, authConfigured: item.authConfigured };
  }

  const MAX_VISIBLE = 10;
  return await ctx.ui.custom<ReviewerModelPick>((tui, theme, keybindings, done) => {
    class ReviewerModelSelector extends Container implements Focusable {
      readonly capturesViewportInput = true;
      private readonly searchInput = new Input();
      private readonly listContainer = new Container();
      private filtered: SelectableModelItem[] = items;
      private selectedIndex = Math.max(0, items.findIndex((item) => item.spec === currentSpec));
      private _focused = false;

      constructor() {
        super();
        this.addChild(new DynamicBorder());
        this.addChild(new Spacer(1));
        this.addChild(new Text(theme.fg("accent", theme.bold("Select reviewer model")), 1, 0));
        this.addChild(new Spacer(1));
        if (initialQuery) this.searchInput.setValue(initialQuery);
        this.searchInput.onSubmit = () => this.confirmSelection();
        this.addChild(this.searchInput);
        this.addChild(new Spacer(1));
        this.addChild(this.listContainer);
        this.addChild(new Spacer(1));
        this.addChild(
          new Text(
            rawKeyHint("↑↓", "navigate") +
              "  " +
              rawKeyHint("type", "filter") +
              "  " +
              keyHint("tui.select.confirm", "select") +
              "  " +
              keyHint("tui.select.cancel", "cancel"),
            1,
            0,
          ),
        );
        this.addChild(new Spacer(1));
        this.addChild(new DynamicBorder());
        this.applyFilter(initialQuery);
      }

      get focused(): boolean {
        return this._focused;
      }

      set focused(value: boolean) {
        this._focused = value;
        this.searchInput.focused = value;
      }

      private updateList(): void {
        this.listContainer.clear();
        if (this.filtered.length === 0) {
          this.listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
          return;
        }

        const startIndex = Math.max(
          0,
          Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE / 2), this.filtered.length - MAX_VISIBLE),
        );
        const endIndex = Math.min(startIndex + MAX_VISIBLE, this.filtered.length);

        for (let i = startIndex; i < endIndex; i++) {
          const item = this.filtered[i];
          const isSelected = i === this.selectedIndex;
          const isCurrent = item.spec === currentSpec;
          const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
          const currentMarker = isCurrent ? theme.fg("accent", "✓ ") : "  ";
          const idText = isSelected ? theme.fg("accent", item.id) : item.id;
          const nameText = item.name ? theme.fg("muted", ` (${item.name})`) : "";
          const providerBadge = item.provider ? ` ${theme.fg("muted", `[${item.provider}]`)}` : "";
          this.listContainer.addChild(new Text(`${cursor}${currentMarker}${idText}${nameText}${providerBadge}`, 0, 0));
        }

        if (startIndex > 0 || endIndex < this.filtered.length) {
          this.listContainer.addChild(
            new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filtered.length})`), 0, 0),
          );
        }
      }

      private applyFilter(query: string): void {
        const trimmed = query.trim();
        this.filtered = trimmed ? fuzzyFilter(items, trimmed, (item) => item.searchText) : items;
        if (trimmed) {
          this.selectedIndex = 0;
        } else {
          const currentIdx = this.filtered.findIndex((item) => item.spec === currentSpec);
          this.selectedIndex = currentIdx >= 0 ? currentIdx : 0;
        }
        this.updateList();
      }

      private confirmSelection(): void {
        const item = this.filtered[this.selectedIndex];
        if (!item) return;
        done({ cancelled: false, spec: item.spec, authConfigured: item.authConfigured });
      }

      handleInput(data: string): void {
        const pageIndex = getSelectPageIndex(keybindings, data, this.selectedIndex, this.filtered.length, MAX_VISIBLE);
        if (keybindings.matches(data, "tui.select.up")) {
          if (this.filtered.length === 0) return;
          this.selectedIndex = this.selectedIndex === 0 ? this.filtered.length - 1 : this.selectedIndex - 1;
          this.updateList();
          tui.requestRender();
        } else if (keybindings.matches(data, "tui.select.down")) {
          if (this.filtered.length === 0) return;
          this.selectedIndex = this.selectedIndex === this.filtered.length - 1 ? 0 : this.selectedIndex + 1;
          this.updateList();
          tui.requestRender();
        } else if (pageIndex !== undefined) {
          if (this.filtered.length === 0) return;
          this.selectedIndex = pageIndex;
          this.updateList();
          tui.requestRender();
        } else if (keybindings.matches(data, "tui.select.confirm")) {
          this.confirmSelection();
        } else if (keybindings.matches(data, "tui.select.cancel")) {
          done({ cancelled: true });
        } else {
          const prev = this.searchInput.getValue();
          this.searchInput.handleInput(data);
          const next = this.searchInput.getValue();
          if (next !== prev) this.applyFilter(next);
          tui.requestRender();
        }
      }
    }

    return new ReviewerModelSelector();
  });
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
    "  /review model [provider/id]    Pick or set the reviewer model (persisted)",
    "  /review model clear            Reset to use the active session model",
    "  /review cancel                 Cancel active background review(s)",
    "  /review status                 Show configured model and review skill",
  ].join("\n");
}

export default function (pi: ExtensionAPI) {
  // Never register recursive reviewer commands/tools inside a reviewer subagent.
  if (process.env[REVIEWER_SUBAGENT_ENV] === "1") {
    return;
  }

  interface ActiveReviewEntry {
    id: symbol;
    source: "command" | "tool";
    target: string;
    targetSummary: string;
    requestedModel?: string;
    resolvedModel?: string;
    isRouterModel: boolean;
    skillName?: string;
    turns: number;
    activity?: string;
    controller: AbortController;
    cancelledByUser: boolean;
  }

  const initialCwd = process.cwd();
  const forwardedArgs = extractForwardedExtensionArgs(process.argv, initialCwd);
  let configuredModel = loadPersistedReviewerModel(settingsPath());
  let latestModelRegistry: ModelRegistry | undefined;
  let latestUiCtx: ExtensionContext | undefined;
  let cachedSkills: SkillSummary[] | undefined;
  let isShuttingDown = false;
  let sessionGeneration = 0;
  const activeReviewEntries = new Map<symbol, ActiveReviewEntry>();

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
      formatReviewerStatusPill(targetCtx.ui.theme, configuredModel, activeReviewEntries.size, activeInfo),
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
    for (const entry of commandReviews) {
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
        `${t.fg("warning", "◉")} ${t.fg("toolTitle", t.bold("Reviewer"))} ${t.fg("dim", "(")}${meta}${t.fg("dim", ")")} ${t.fg("muted", "reviewing")} ${t.fg("accent", entry.targetSummary)} ${t.fg("dim", "· /review cancel")}`,
      );
      if (entry.activity) {
        lines.push(`  ${t.fg("dim", "↳")} ${t.fg("muted", entry.activity)}`);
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
        inheritsSessionModel,
        thinkingLevel: inheritsSessionModel ? params.ctx.thinkingLevel : undefined,
        agentDir: getAgentDir(),
        forwardedArgs,
        signal: controller.signal,
        onUpdate: (snapshot) => {
          const prevResolved = entry.resolvedModel;
          entry.targetSummary = snapshot.targetSummary;
          entry.resolvedModel = snapshot.model;
          entry.turns = snapshot.usage.turns;
          entry.activity = getLatestToolCallSummary(snapshot.messages);
          if (entry.resolvedModel !== prevResolved) {
            updateStatus(params.ctx);
          }
          if (params.source === "command") {
            updateWidget(params.ctx);
          }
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
    }
  }

  pi.on("session_start", (event, ctx) => {
    isShuttingDown = false;
    rememberUiCtx(ctx);
    if (event.reason && event.reason !== "startup") {
      sessionGeneration += 1;
      abortAllActiveReviews(false);
    }
    configuredModel = loadPersistedReviewerModel(settingsPath());
    latestModelRegistry = ctx.modelRegistry;
    updateStatus(ctx);
    updateWidget(ctx);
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
    description: "Launch a code reviewer subagent or configure the reviewer model",
    getArgumentCompletions: (prefix) => {
      const trimmedStart = prefix.trimStart();
      const firstSpace = trimmedStart.search(/\s/);

      if (firstSpace === -1) {
        const lower = trimmedStart.toLowerCase();
        const matches = COMMAND_COMPLETIONS.filter((item) => item.value.startsWith(lower));
        return matches.length > 0 ? matches.map((item) => ({ ...item })) : null;
      }

      const cmd = trimmedStart.slice(0, firstSpace).toLowerCase();
      const rest = trimmedStart.slice(firstSpace).trimStart();
      if (cmd === "model") {
        const lowerRest = rest.toLowerCase();
        const items: Array<{ value: string; label: string; description?: string }> = [];
        if ("clear".startsWith(lowerRest)) {
          items.push({ value: "model clear", label: "clear", description: "Use the active session model" });
        }
        const registry = latestModelRegistry;
        if (registry) {
          const available = registry.getAvailable();
          const pool = available.length > 0 ? available : registry.getAll();
          for (const m of pool) {
            const full = `${m.provider}/${m.id}`;
            if (full.toLowerCase().startsWith(lowerRest) || m.id.toLowerCase().startsWith(lowerRest)) {
              items.push({ value: `model ${full}`, label: full });
            }
          }
        }
        return items.length > 0 ? items.slice(0, 30) : null;
      }

      return null;
    },

    handler: async (args, ctx) => {
      latestModelRegistry = ctx.modelRegistry;
      const skills = refreshSkillsFromCommandCtx(ctx);
      const action = parseReviewCommand(args);

      if (action.type === "help") {
        ctx.ui.notify(renderHelpText(), "info");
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

      if (action.type === "status") {
        const { model, inheritsSessionModel } = resolveEffectiveModel(ctx);
        const skill = currentReviewSkill(skills);
        const modelInfo = configuredModel
          ? `${configuredModel} (persisted in settings.json)`
          : model
            ? `${model} (inheriting active session model)`
            : "(no model configured)";
        const skillInfo = skill ? `${skill.name} (${skill.filePath})` : "none (using extensions/reviewer.md)";
        ctx.ui.notify(`Reviewer model: ${modelInfo}\nReview skill: ${skillInfo}`, "info");
        return;
      }

      if (action.type === "model-clear") {
        configuredModel = undefined;
        try {
          savePersistedReviewerModel(settingsPath(), undefined);
        } catch (error) {
          ctx.ui.notify(
            `Failed to update settings.json: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }
        updateStatus(ctx);
        ctx.ui.notify("Reviewer model cleared. Reviews will use the active session model.", "info");
        return;
      }

      const applyModelSelection = (spec: string | undefined, authConfigured: boolean) => {
        configuredModel = spec;
        try {
          savePersistedReviewerModel(settingsPath(), spec);
        } catch (error) {
          ctx.ui.notify(
            `Failed to save reviewer model: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }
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
      "If a code-review skill is installed in the session, the reviewer automatically follows that skill.",
      "Use this to get an independent review of your work before finishing significant changes or whenever a review is requested.",
    ].join(" "),
    promptSnippet: "Launch an independent code reviewer subagent to review changes, PRs, commits, or files",
    promptGuidelines: [
      "Use the `review` tool to have the configured reviewer subagent inspect your work (e.g., target: 'uncommitted', 'staged', 'branch', 'pr 123', or specific files/changes).",
      "Provide concise context or specific concerns in `focus` when helpful.",
    ],
    parameters: ReviewToolParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      latestModelRegistry = ctx.modelRegistry;
      const effectiveCwd = resolve(ctx.cwd, params.cwd ?? ".");

      const { result } = await runReview({
        source: "tool",
        target: params.target,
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
