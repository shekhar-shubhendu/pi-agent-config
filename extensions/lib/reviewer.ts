import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export {
  resolveReviewerModelSpec,
  type ModelCandidate,
  type ResolveModelResult,
} from "./model-list.ts";
import type { ModelCandidate } from "./model-list.ts";
import { isThinkingLevel, parseThinkingLevelArg, THINKING_LEVELS, thinkingLevelCompletions, type ThinkingLevelSetting } from "./thinking.ts";
import { mutateSettings, readSettings, registerSettingValidator } from "./settings.ts";

export const REVIEWER_SUBAGENT_ENV = "PI_REVIEWER_SUBAGENT";
export const REVIEWER_READ_ONLY_TOOLS = ["read", "grep", "find", "ls", "bash"] as const;

export interface SkillSummary {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  scope?: string;
}

export type ReviewCommandAction =
  | { type: "interactive" }
  | { type: "status" }
  | { type: "toggle"; enabled: boolean }
  | { type: "help" }
  | { type: "model-interactive" }
  | { type: "model-clear" }
  | { type: "model-set"; spec: string }
  | { type: "thinking-interactive" }
  | { type: "thinking-set"; level: ThinkingLevelSetting | undefined }
  | { type: "thinking-invalid"; error: string }
  | { type: "cancel" }
  | { type: "view" }
  | { type: "review"; target: string };

export interface ReviewUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}

export interface ReviewMessagePart {
  type: string;
  text?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

export interface ReviewMessage {
  role: "user" | "assistant" | "toolResult";
  content: ReviewMessagePart[];
  model?: string;
  provider?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: { total?: number };
  };
}

export type ReviewStatus = "pending" | "running" | "completed" | "failed" | "aborted";

/**
 * Loaded inside the reviewer subagent (`-e`), it forwards lines appended to the
 * steering file as steering messages for the running review.
 */
const STEER_BRIDGE_SOURCE = `import { readFileSync } from "node:fs";

export default function (pi) {
  const file = process.env.PI_REVIEW_STEER_FILE;
  if (!file) return;
  let offset = 0;
  const timer = setInterval(() => {
    let data = "";
    try {
      data = readFileSync(file, "utf8");
    } catch {
      return;
    }
    if (data.length <= offset) return;
    const fresh = data.slice(offset);
    offset = data.length;
    for (const line of fresh.split("\\n")) {
      const text = line.trim();
      if (!text) continue;
      try {
        pi.sendUserMessage(text, { deliverAs: "steer" });
      } catch {
        // The run may already have settled; a dropped steer is not fatal.
      }
    }
  }, 250);
  timer.unref?.();
}
`;

export interface ReviewRunResult {
  target: string;
  targetSummary: string;
  requestedModel?: string;
  model?: string;
  skillName?: string;
  skillPath?: string;
  status: ReviewStatus;
  exitCode: number | null;
  terminationSignal?: NodeJS.Signals;
  messages: ReviewMessage[];
  output: string;
  stderr: string;
  usage: ReviewUsage;
  stopReason?: string;
  errorMessage?: string;
  durationMs: number;
}

export interface RunReviewSubagentOptions {
  target: string;
  focus?: string;
  basePrompt: string;
  reviewSkill?: SkillSummary;
  cwd: string;
  model?: string;
  thinkingLevel?: string;
  agentDir?: string;
  forwardedArgs?: string[];
  signal?: AbortSignal;
  onUpdate?: (result: ReviewRunResult) => void;
  piCommand?: { command: string; args: string[] };
  env?: NodeJS.ProcessEnv;
  postExitCloseGraceMs?: number;
  /**
   * Called once the reviewer process is running, with a handle the caller can use
   * to steer it. Steering is delivered to the subagent through a small bridge
   * extension, because `--mode json` exposes no other input channel.
   */
  onSpawn?: (handle: ReviewSteerHandle) => void;
}

export interface ReviewSteerHandle {
  /** Queue a steering message for the running reviewer. Returns false if it stopped. */
  steer(text: string): boolean;
}

function normalizeReviewerSetting(value: unknown): Record<string, unknown> {
  if (typeof value === "string" && value.trim()) return { model: value.trim() };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

export function loadReviewerConfig(settingsFilePath: string): {
  enabled: boolean;
  model: string | undefined;
  thinking: ThinkingLevelSetting | undefined;
} {
  const { enabled, model, thinking } = normalizeReviewerSetting(readSettings(settingsFilePath).reviewer);
  return {
    enabled: enabled !== false,
    model: typeof model === "string" ? model.trim() || undefined : undefined,
    thinking: isThinkingLevel(thinking) ? thinking : undefined,
  };
}

export function loadPersistedReviewerModel(settingsFilePath: string): string | undefined {
  return loadReviewerConfig(settingsFilePath).model;
}

/** Report malformed reviewer settings without preventing Pi from starting. */
registerSettingValidator("reviewer", (value) => {
  if (typeof value === "string") return value.trim() ? undefined : 'must be a "provider/model" string';
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return 'must be a "provider/model" string or a settings object';
  }
  const { enabled, model } = value as Record<string, unknown>;
  if (enabled !== undefined && typeof enabled !== "boolean") return '"enabled" must be a boolean';
  if (model !== undefined && (typeof model !== "string" || !model.trim())) {
    return '"model" must be a "provider/model" string';
  }
  const { thinking } = value as Record<string, unknown>;
  if (thinking !== undefined && !isThinkingLevel(thinking)) {
    return `"thinking" must be one of ${THINKING_LEVELS.join(", ")}`;
  }
  return undefined;
});

/** Update only the requested field, atomically preserving concurrent settings changes. */
function saveReviewerSetting(
  settingsFilePath: string,
  key: "model" | "enabled" | "thinking",
  value: string | boolean | undefined,
): void {
  const result = mutateSettings((current) => {
    const existing = normalizeReviewerSetting(current.reviewer);
    if (value === undefined) delete existing[key];
    else existing[key] = value;
    return { reviewer: Object.keys(existing).length === 0 ? undefined : existing };
  }, { path: settingsFilePath });
  if (!result.ok) throw new Error(result.error);
}

export function savePersistedReviewerModel(settingsFilePath: string, model: string | undefined): void {
  saveReviewerSetting(settingsFilePath, "model", model?.trim() || undefined);
}

export function savePersistedReviewerThinking(settingsFilePath: string, level: ThinkingLevelSetting | undefined): void {
  saveReviewerSetting(settingsFilePath, "thinking", level);
}

export function saveReviewerEnabled(settingsFilePath: string, enabled: boolean): void {
  saveReviewerSetting(settingsFilePath, "enabled", enabled);
}

export function shortModelLabel(modelSpec: string | undefined): string {
  if (!modelSpec) return "session";
  const slash = modelSpec.indexOf("/");
  return slash !== -1 ? modelSpec.slice(slash + 1) : modelSpec;
}

export interface ActiveReviewStatusInfo {
  requestedModel?: string;
  resolvedModel?: string;
  isRouterModel?: boolean;
}

export function formatReviewModelDisplay(
  requestedModel: string | undefined,
  resolvedModel?: string,
  isRouterModel = false,
): string {
  const requestedShort = requestedModel ? shortModelLabel(requestedModel) : undefined;
  const resolvedShort = resolvedModel ? shortModelLabel(resolvedModel) : undefined;
  const isAuto = isRouterModel || requestedShort === "auto";

  if (isAuto) {
    if (resolvedShort && resolvedShort !== requestedShort && resolvedShort !== "auto") {
      return `${requestedShort ?? "auto"} → ${resolvedShort}`;
    }
    return requestedShort ?? "auto";
  }

  if (resolvedShort && requestedShort && resolvedShort !== requestedShort) {
    return `${requestedShort} → ${resolvedShort}`;
  }

  return shortModelLabel(resolvedModel ?? requestedModel);
}

export function formatReviewerStatus(
  configuredModel: string | undefined,
  activeCount: number,
  activeReviews?: readonly ActiveReviewStatusInfo[],
): string {
  if (activeCount > 0) {
    const routeLabels: string[] = [];
    if (activeReviews && activeReviews.length > 0) {
      for (const item of activeReviews) {
        const requestedShort = item.requestedModel ? shortModelLabel(item.requestedModel) : undefined;
        const resolvedShort = item.resolvedModel ? shortModelLabel(item.resolvedModel) : undefined;
        const isRouted =
          Boolean(item.isRouterModel) ||
          requestedShort === "auto" ||
          Boolean(resolvedShort && requestedShort && resolvedShort !== requestedShort);
        if (isRouted) {
          const label = formatReviewModelDisplay(item.requestedModel, item.resolvedModel, item.isRouterModel);
          if (!routeLabels.includes(label)) routeLabels.push(label);
        }
      }
    }

    if (routeLabels.length > 0) {
      const routesText = routeLabels.join(", ");
      return activeCount > 1
        ? `Reviewer: reviewing (${activeCount} · ${routesText})…`
        : `Reviewer: reviewing (${routesText})…`;
    }

    return activeCount > 1 ? `Reviewer: reviewing (${activeCount})…` : "Reviewer: reviewing…";
  }
  return `Reviewer: ${shortModelLabel(configuredModel)}`;
}

export function stripFrontmatter(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return normalized;
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return normalized;
  const after = end + 4;
  if (after < normalized.length && normalized[after] !== "\n") return normalized;
  return normalized.slice(after).replace(/^\n+/, "");
}

const EXACT_CODE_REVIEW_SKILL_NAMES = [
  "code-review",
  "code_review",
  "codereview",
  "code-reviewer",
  "code_reviewer",
  "pr-review",
  "pr_review",
  "pull-request-review",
  "review",
] as const;

const CODE_REVIEW_NAME_PATTERN =
  /(^|[-_])(code[-_]?review(er)?|pr[-_]?review(er)?|pull[-_]?request[-_]?review(er)?|diff[-_]?review(er)?|review[-_]?code|review[-_]?pr)($|[-_])/i;

const CODE_REVIEW_DESC_LEAD_PATTERN =
  /^\s*(runs?|performs?|conducts?|executes?|provides?|does)?\s*(an?\s+)?(structured\s+|thorough\s+|automated\s+|independent\s+)?(code|pr|pull\s+request|diff|change)\s+review\b/i;

function scoreCodeReviewSkill(skill: SkillSummary): number {
  const name = skill.name.trim().toLowerCase();
  const desc = (skill.description ?? "").trim();
  const isProject = skill.scope === "project" ? 1 : 0;

  const exactIdx = EXACT_CODE_REVIEW_SKILL_NAMES.indexOf(name as (typeof EXACT_CODE_REVIEW_SKILL_NAMES)[number]);
  if (exactIdx !== -1) {
    return 1000 - exactIdx * 10 + isProject;
  }

  if (CODE_REVIEW_NAME_PATTERN.test(name)) {
    return 500 + isProject;
  }

  if (CODE_REVIEW_DESC_LEAD_PATTERN.test(desc)) {
    return 200 + isProject;
  }

  if (name.includes("review") && /\b(code|pr|pull\s+request|diff)\s+review\b/i.test(desc)) {
    return 100 + isProject;
  }

  return 0;
}

export function findCodeReviewSkill(skills: readonly SkillSummary[]): SkillSummary | undefined {
  let best: SkillSummary | undefined;
  let bestScore = 0;

  for (const skill of skills) {
    const score = scoreCodeReviewSkill(skill);
    if (score > bestScore) {
      bestScore = score;
      best = skill;
    }
  }

  return best;
}

export function formatSkillBlock(skill: SkillSummary): string | undefined {
  try {
    const raw = readFileSync(skill.filePath, "utf8");
    const body = stripFrontmatter(raw).trim();
    if (!body) return undefined;
    return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
  } catch {
    return undefined;
  }
}

const COMMAND_COMPLETIONS = [
  { value: "staged", label: "staged", description: "Review staged git changes" },
  { value: "unstaged", label: "unstaged", description: "Review unstaged working tree changes" },
  { value: "uncommitted", label: "uncommitted", description: "Review all uncommitted changes" },
  { value: "diff", label: "diff", description: "Review all uncommitted changes" },
  { value: "pr", label: "pr", description: "Review a pull request (current branch or PR #/URL)" },
  { value: "branch", label: "branch", description: "Review current branch diff against base branch" },
  { value: "commit", label: "commit", description: "Review a commit or commit range" },
  { value: "on", label: "on", description: "Enable new reviews" },
  { value: "off", label: "off", description: "Disable new reviews" },
  { value: "model", label: "model", description: "Configure or view the reviewer model" },
  { value: "thinking", label: "thinking", description: "Set the reviewer thinking level" },
  { value: "view", label: "view", description: "Open review inspector overlay (Ctrl+R / Cmd+R)" },
  { value: "cancel", label: "cancel", description: "Cancel active background review(s)" },
  { value: "status", label: "status", description: "Show reviewer state, model, and active review skill" },
  { value: "help", label: "help", description: "Show /review usage" },
] as const;

export function buildReviewCompletions(prefix: string, getModels: () => readonly ModelCandidate[]) {
  const trimmedStart = prefix.trimStart();
  const firstSpace = trimmedStart.search(/\s/);
  const command = (firstSpace < 0 ? trimmedStart : trimmedStart.slice(0, firstSpace)).toLowerCase();
  if (command === "thinking") {
    const rest = firstSpace < 0 ? "" : trimmedStart.slice(firstSpace).trimStart();
    const items = thinkingLevelCompletions(rest, "thinking ");
    return items.length > 0 ? items : null;
  }
  if (command === "model") {
    const rest = firstSpace < 0 ? "" : trimmedStart.slice(firstSpace).trimStart().toLowerCase();
    const items: Array<{ value: string; label: string; description?: string }> = [];
    if ("clear".startsWith(rest)) {
      items.push({ value: "model clear", label: "clear", description: "Use the active session model" });
    }
    for (const { provider, id } of getModels()) {
      const full = `${provider}/${id}`;
      if (full.toLowerCase().startsWith(rest) || id.toLowerCase().startsWith(rest)) {
        items.push({ value: `model ${full}`, label: full });
        if (items.length >= 30) break;
      }
    }
    return items.length > 0 ? items : null;
  }
  if (firstSpace >= 0) return null;
  const matches = COMMAND_COMPLETIONS.filter((item) => item.value.startsWith(command));
  return matches.length > 0 ? matches.map((item) => ({ ...item })) : null;
}

export function parseReviewCommand(rawArgs: string): ReviewCommandAction {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { type: "interactive" };

  const spaceIdx = trimmed.search(/\s/);
  const first = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx).trim();

  if ((first === "on" || first === "off") && !rest) {
    return { type: "toggle", enabled: first === "on" };
  }
  if (first === "status" && !rest) {
    return { type: "status" };
  }
  if ((first === "help" || first === "-h" || first === "--help") && !rest) {
    return { type: "help" };
  }
  if ((first === "cancel" || first === "stop") && !rest) {
    return { type: "cancel" };
  }
  if ((first === "view" || first === "inspect") && !rest) {
    return { type: "view" };
  }
  if (first === "thinking") {
    if (!rest) return { type: "thinking-interactive" };
    const parsed = parseThinkingLevelArg(rest);
    // Reject bad levels here instead of treating them as a review target.
    return parsed.ok ? { type: "thinking-set", level: parsed.level } : { type: "thinking-invalid", error: parsed.error };
  }
  if (first === "model") {
    if (!rest) return { type: "model-interactive" };
    const lowerRest = rest.toLowerCase();
    if (lowerRest === "clear" || lowerRest === "default" || lowerRest === "reset" || lowerRest === "none") {
      return { type: "model-clear" };
    }
    return { type: "model-set", spec: rest };
  }

  return { type: "review", target: trimmed };
}

function looksLikePrId(token: string): boolean {
  return /^#?\d+$/.test(token) || /^https?:\/\/\S+$/i.test(token);
}

function looksLikeGitRef(token: string): boolean {
  if (!token || /[,;!?]/.test(token)) return false;
  if (/^HEAD([~^]\d*)*$/i.test(token)) return true;
  if (/^[0-9a-f]{6,40}$/i.test(token)) return true;
  if (/^[\w./-]+\.{2,3}[\w./-]+$/.test(token)) return true;
  if (/^(origin\/|upstream\/)?(main|master|develop|dev|staging|trunk)$/i.test(token)) return true;
  if (/^(origin|upstream)\/[\w./-]+$/.test(token)) return true;
  if (/^v?\d+\.\d+[\w.-]*$/.test(token)) return true;
  return false;
}

export function buildReviewPrompt(input: {
  target: string;
  focus?: string;
  basePrompt: string;
  reviewSkill?: SkillSummary;
}): { targetSummary: string; taskPrompt: string; useFallbackSystemPrompt: boolean } {
  const rawTarget = input.target.trim();
  const spaceIdx = rawTarget.search(/\s/);
  const head = (spaceIdx === -1 ? rawTarget : rawTarget.slice(0, spaceIdx)).toLowerCase();
  const tail = spaceIdx === -1 ? "" : rawTarget.slice(spaceIdx).trim();

  let targetSummary = rawTarget;
  let scopeInstruction = "";
  let extraInstructions = "";

  if (head === "staged") {
    targetSummary = tail ? `staged (${tail})` : "staged changes";
    scopeInstruction =
      "Review all currently staged git changes. Inspect `git status --short` and `git diff --cached` (and read surrounding files as needed for full context). If nothing is staged, say so clearly.";
    extraInstructions = tail;
  } else if (head === "unstaged") {
    targetSummary = tail ? `unstaged (${tail})` : "unstaged changes";
    scopeInstruction =
      "Review all currently unstaged working tree changes. Inspect `git status --short`, `git diff`, and any relevant untracked files (and read surrounding code as needed for context). If there are no unstaged changes, say so clearly.";
    extraInstructions = tail;
  } else if (head === "uncommitted" || head === "diff" || head === "working-tree") {
    targetSummary = tail ? `uncommitted (${tail})` : "uncommitted changes";
    scopeInstruction =
      "Review all uncommitted changes in the working tree: inspect `git status --short`, staged changes (`git diff --cached`), unstaged changes (`git diff`), and relevant untracked files, reading surrounding code for context. If the working tree is clean, say so clearly.";
    extraInstructions = tail;
  } else if (head === "pr") {
    const tailSpace = tail.search(/\s/);
    const firstTail = tailSpace === -1 ? tail : tail.slice(0, tailSpace);
    const restTail = tailSpace === -1 ? "" : tail.slice(tailSpace).trim();

    if (firstTail && looksLikePrId(firstTail)) {
      const prRef = firstTail.replace(/^#/, "");
      targetSummary = restTail ? `PR ${firstTail} (${restTail})` : `PR ${firstTail}`;
      scopeInstruction = `Review pull request ${prRef}. Inspect it using \`gh pr view ${prRef}\` and \`gh pr diff ${prRef}\` (and read relevant repository files for surrounding context). If \`gh\` is unavailable or unauthenticated, report the error clearly.`;
      extraInstructions = restTail;
    } else {
      targetSummary = tail ? `current PR (${tail})` : "current branch PR";
      scopeInstruction =
        "Review the pull request associated with the current branch. Inspect it using `gh pr view` and `gh pr diff` (and read relevant repository files for surrounding context). If no PR exists or `gh` is unavailable, report that clearly.";
      extraInstructions = tail;
    }
  } else if (head === "branch") {
    const tailSpace = tail.search(/\s/);
    const firstTail = tailSpace === -1 ? tail : tail.slice(0, tailSpace);
    const restTail = tailSpace === -1 ? "" : tail.slice(tailSpace).trim();

    if (firstTail && (!restTail || looksLikeGitRef(firstTail))) {
      targetSummary = restTail ? `branch vs ${firstTail} (${restTail})` : `branch vs ${firstTail}`;
      scopeInstruction = `Review the current branch's changes relative to \`${firstTail}\`. Inspect \`git log --oneline ${firstTail}..HEAD\` and \`git diff ${firstTail}...HEAD\` (plus surrounding files for context).`;
      extraInstructions = restTail;
    } else {
      targetSummary = tail ? `current branch (${tail})` : "current branch vs base";
      scopeInstruction =
        "Review the current branch's changes relative to the repository's default base branch (detect `origin/HEAD`, `origin/main`, `main`, `origin/master`, or `master`). Inspect the commit log and three-dot diff against that base branch, plus surrounding files for context.";
      extraInstructions = tail;
    }
  } else if (head === "commit") {
    const tailSpace = tail.search(/\s/);
    const firstTail = tailSpace === -1 ? tail : tail.slice(0, tailSpace);
    const restTail = tailSpace === -1 ? "" : tail.slice(tailSpace).trim();

    if (firstTail && (!restTail || looksLikeGitRef(firstTail))) {
      targetSummary = restTail ? `commit ${firstTail} (${restTail})` : `commit ${firstTail}`;
      scopeInstruction = firstTail.includes("..")
        ? `Review commit range \`${firstTail}\`. Inspect \`git log --oneline ${firstTail}\` and \`git diff ${firstTail}\` (plus surrounding files for context).`
        : `Review commit \`${firstTail}\`. Inspect \`git show ${firstTail}\` (plus surrounding files for context).`;
      extraInstructions = restTail;
    } else if (!tail) {
      targetSummary = "commit HEAD";
      scopeInstruction = "Review the latest commit (`git show HEAD`), reading surrounding files as needed for context.";
    } else {
      targetSummary = `commit (${tail})`;
      scopeInstruction = `Review commit(s) as requested: ${tail}. Use read-only git commands and file inspection to examine the relevant commit(s) and surrounding code.`;
    }
  } else {
    targetSummary = rawTarget;
    scopeInstruction = `Review the following target requested by the user/caller:\n${rawTarget}\n\nDetermine the appropriate read-only commands or files to inspect (git diffs, commits, PRs via \`gh\`, or files in the workspace) and read enough surrounding context to give an accurate, grounded review.`;
  }

  const skillBlock = input.reviewSkill ? formatSkillBlock(input.reviewSkill) : undefined;
  const sections: string[] = [];

  if (input.reviewSkill) {
    if (skillBlock) {
      sections.push(
        skillBlock,
        "",
        `Review request: ${targetSummary}`,
        "",
        `You MUST follow the \`${input.reviewSkill.name}\` skill loaded above (resolving any referenced files relative to \`${input.reviewSkill.baseDir}\`) to perform this review. Do not modify source code under review.`,
      );
    } else {
      sections.push(
        `Review request: ${targetSummary}`,
        "",
        `A code-review skill (\`${input.reviewSkill.name}\`) is installed at \`${input.reviewSkill.filePath}\` (base directory \`${input.reviewSkill.baseDir}\`). You MUST read and follow that skill (resolving relative paths against its base directory) to perform this review. Do not modify source code under review.`,
      );
    }
  } else {
    sections.push(`Review request: ${targetSummary}`);
  }

  sections.push("", "## Target", scopeInstruction);

  if (extraInstructions) {
    sections.push("", "## Additional Instructions", extraInstructions);
  }

  if (input.focus?.trim()) {
    sections.push("", "## Focus & Context", input.focus.trim());
  }

  const useFallbackSystemPrompt = !input.reviewSkill;
  if (useFallbackSystemPrompt && input.basePrompt.trim()) {
    sections.push("", "## Reviewer Guidelines", input.basePrompt.trim());
  }

  return {
    targetSummary,
    taskPrompt: sections.join("\n"),
    useFallbackSystemPrompt,
  };
}

export function extractForwardedExtensionArgs(argv: readonly string[], baseCwd: string): string[] {
  const forwarded: string[] = [];
  const args = argv.slice(2);

  const resolvePathArg = (value: string): string => {
    if (
      isAbsolute(value) ||
      value.startsWith("npm:") ||
      value.startsWith("git:") ||
      value.startsWith("http://") ||
      value.startsWith("https://")
    ) {
      return value;
    }
    const candidate = resolve(baseCwd, value);
    return existsSync(candidate) ? candidate : value;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-ne" || arg === "--no-extensions") {
      forwarded.push("--no-extensions");
    } else if (arg === "-ns" || arg === "--no-skills") {
      forwarded.push("--no-skills");
    } else if ((arg === "-e" || arg === "--extension") && i + 1 < args.length) {
      forwarded.push("-e", resolvePathArg(args[++i]));
    } else if (arg.startsWith("--extension=")) {
      forwarded.push("-e", resolvePathArg(arg.slice("--extension=".length)));
    } else if (arg === "--skill" && i + 1 < args.length) {
      forwarded.push("--skill", resolvePathArg(args[++i]));
    } else if (arg.startsWith("--skill=")) {
      forwarded.push("--skill", resolvePathArg(arg.slice("--skill=".length)));
    }
  }

  return forwarded;
}

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript =
    currentScript !== undefined &&
    (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (!isGenericRuntime) {
    return { command: process.execPath, args };
  }

  return { command: "pi", args };
}

export function getFinalAssistantOutput(messages: readonly ReviewMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      const texts = msg.content
        .filter((part) => part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0)
        .map((part) => part.text as string);
      if (texts.length > 0) return texts.join("\n\n");
    }
  }
  return "";
}

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatReviewUsage(usage: ReviewUsage, model?: string): string {
  const parts: string[] = [];
  if (usage.turns > 0) parts.push(`${usage.turns} turn${usage.turns === 1 ? "" : "s"}`);
  if (usage.input > 0) parts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output > 0) parts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead > 0) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite > 0) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (usage.cost > 0) parts.push(`$${usage.cost.toFixed(4)}`);
  if (model) parts.push(model);
  return parts.join(" ");
}

export function getLatestToolCallSummary(messages: readonly ReviewMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    for (let j = msg.content.length - 1; j >= 0; j--) {
      const part = msg.content[j];
      if (part.type === "toolCall" && part.name) {
        const args = part.arguments ?? {};
        if (part.name === "bash" && typeof args.command === "string") {
          const cmd = args.command.replace(/\s+/g, " ").trim();
          return `$ ${cmd.length > 60 ? `${cmd.slice(0, 60)}…` : cmd}`;
        }
        const pathArg = args.path ?? args.file_path ?? args.pattern;
        if (typeof pathArg === "string") {
          return `${part.name} ${pathArg}`;
        }
        return part.name;
      }
    }
  }
  return undefined;
}

export function formatReviewWidgetTail(text: string, maxLines: number, maxWidth: number): string[] {
  const lines = text.split("\n").map((line) => line.replace(/\s+$/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (maxLines <= 0) return [];
  return lines
    .slice(-maxLines)
    .map((line) => (line.length > maxWidth ? `${line.slice(0, Math.max(0, maxWidth - 1))}…` : line));
}

export function buildReviewFailureText(result: ReviewRunResult): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const add = (label: string, value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    parts.push(`${label}: ${trimmed}`);
  };
  add("Error", result.errorMessage);
  add("Signal", result.terminationSignal);
  add("stderr", result.stderr);
  add("Reviewer output", result.output);
  return parts.join("\n\n") || "(no output)";
}

export async function runReviewSubagent(options: RunReviewSubagentOptions): Promise<ReviewRunResult> {
  const startedAt = Date.now();
  const { targetSummary, taskPrompt, useFallbackSystemPrompt } = buildReviewPrompt({
    target: options.target,
    focus: options.focus,
    basePrompt: options.basePrompt,
    reviewSkill: options.reviewSkill,
  });

  const currentResult: ReviewRunResult = {
    target: options.target,
    targetSummary,
    requestedModel: options.model,
    model: options.model,
    skillName: options.reviewSkill?.name,
    skillPath: options.reviewSkill?.filePath,
    status: "running",
    exitCode: null,
    messages: [],
    output: "",
    stderr: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
    durationMs: 0,
  };

  if (options.signal?.aborted) {
    currentResult.status = "aborted";
    currentResult.errorMessage = "Review was aborted before starting.";
    currentResult.durationMs = Date.now() - startedAt;
    return currentResult;
  }

  if (!existsSync(options.cwd)) {
    currentResult.status = "failed";
    currentResult.errorMessage = `Working directory does not exist: ${options.cwd}`;
    currentResult.durationMs = Date.now() - startedAt;
    return currentResult;
  }

  const args: string[] = ["--mode", "json", "-p", "--no-session", "--tools", REVIEWER_READ_ONLY_TOOLS.join(",")];
  if (options.agentDir) {
    args.push("--agent-dir", options.agentDir);
  }
  if (options.forwardedArgs && options.forwardedArgs.length > 0) {
    args.push(...options.forwardedArgs);
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.thinkingLevel) {
    args.push("--thinking", options.thinkingLevel);
  }

  let tmpDir: string | null = null;
  let tmpPromptPath: string | null = null;
  let steerPath: string | null = null;

  try {
    if (options.onSpawn) {
      tmpDir = await mkdtemp(join(tmpdir(), "pi-reviewer-"));
      steerPath = join(tmpDir, "steer.jsonl");
      await writeFile(steerPath, "", { encoding: "utf8", mode: 0o600 });
      const bridgePath = join(tmpDir, "steer-bridge.ts");
      await writeFile(bridgePath, STEER_BRIDGE_SOURCE, { encoding: "utf8", mode: 0o600 });
      args.push("-e", bridgePath);
    }
    if (useFallbackSystemPrompt && options.basePrompt.trim()) {
      tmpDir ??= await mkdtemp(join(tmpdir(), "pi-reviewer-"));
      tmpPromptPath = join(tmpDir, "reviewer-prompt.md");
      await writeFile(tmpPromptPath, options.basePrompt, { encoding: "utf8", mode: 0o600 });
      args.push("--append-system-prompt", tmpPromptPath);
    }

    if (options.signal?.aborted) {
      currentResult.status = "aborted";
      currentResult.errorMessage = "Review was aborted before starting.";
      currentResult.durationMs = Date.now() - startedAt;
      return currentResult;
    }

    args.push(taskPrompt);
    options.onUpdate?.({ ...currentResult, durationMs: Date.now() - startedAt });

    const invocation = options.piCommand
      ? { command: options.piCommand.command, args: [...options.piCommand.args, ...args] }
      : getPiInvocation(args);

    let wasAborted = false;
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }>(
      (resolveOutcome) => {
        let settled = false;
        let exited = false;
        let closed = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let postExitTimer: ReturnType<typeof setTimeout> | undefined;
        let buffer = "";
        const useDetachedGroup = process.platform !== "win32";
        const postExitGraceMs = options.postExitCloseGraceMs ?? 500;

        const processLine = (line: string) => {
          if (!line.trim()) return;
          let event: { type?: string; message?: ReviewMessage };
          try {
            event = JSON.parse(line) as { type?: string; message?: ReviewMessage };
          } catch {
            return;
          }
          if (!event.message) return;
          const msg = event.message;

          if (event.type === "message_start") {
            if (msg.role === "assistant" && msg.model) {
              const resolved = msg.provider ? `${msg.provider}/${msg.model}` : msg.model;
              if (resolved !== currentResult.model) {
                currentResult.model = resolved;
                currentResult.durationMs = Date.now() - startedAt;
                options.onUpdate?.({ ...currentResult });
              }
            }
            return;
          }

          if (event.type !== "message_end") return;
          if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "toolResult") return;

          currentResult.messages.push(msg);
          if (msg.role === "assistant") {
            currentResult.usage.turns += 1;
            currentResult.usage.input += msg.usage?.input ?? 0;
            currentResult.usage.output += msg.usage?.output ?? 0;
            currentResult.usage.cacheRead += msg.usage?.cacheRead ?? 0;
            currentResult.usage.cacheWrite += msg.usage?.cacheWrite ?? 0;
            currentResult.usage.cost += msg.usage?.cost?.total ?? 0;
            if (msg.usage?.totalTokens) {
              currentResult.usage.contextTokens = msg.usage.totalTokens;
            }
            if (msg.model) {
              currentResult.model = msg.provider ? `${msg.provider}/${msg.model}` : msg.model;
            }
            currentResult.stopReason = msg.stopReason;
            if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
            currentResult.output = getFinalAssistantOutput(currentResult.messages);
          }
          currentResult.durationMs = Date.now() - startedAt;
          options.onUpdate?.({ ...currentResult });
        };

        let proc: ReturnType<typeof spawn>;

        const killProcessTree = (signal: NodeJS.Signals): boolean => {
          if (useDetachedGroup && proc?.pid) {
            try {
              process.kill(-proc.pid, signal);
              return true;
            } catch {
              // Fall back to direct kill if the process group is already gone.
            }
          }
          try {
            return proc.kill(signal);
          } catch {
            return false;
          }
        };

        const finish = (res: { code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }) => {
          if (settled) return;
          settled = true;
          closed = true;
          if (killTimer) clearTimeout(killTimer);
          if (postExitTimer) clearTimeout(postExitTimer);
          if (options.signal) options.signal.removeEventListener("abort", abortProcess);
          resolveOutcome(res);
        };

        const abortProcess = () => {
          if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
          if (!killProcessTree("SIGTERM")) return;
          wasAborted = true;
          killTimer = setTimeout(() => {
            if (!closed && !exited) killProcessTree("SIGKILL");
          }, 5000);
        };

        try {
          proc = spawn(invocation.command, invocation.args, {
            cwd: options.cwd,
            shell: false,
            detached: useDetachedGroup,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...(options.env ?? process.env),
              [REVIEWER_SUBAGENT_ENV]: "1",
              ...(steerPath ? { PI_REVIEW_STEER_FILE: steerPath } : {}),
            },
          });
        } catch (error) {
          finish({
            code: null,
            signal: null,
            spawnError: error instanceof Error ? error : new Error(String(error)),
          });
          return;
        }

        proc.stdout?.setEncoding("utf8");
        proc.stderr?.setEncoding("utf8");
        proc.stdout?.on("data", (chunk: string) => {
          const lines = chunk.split("\n");
          lines[0] = buffer + lines[0];
          buffer = lines.pop() ?? "";
          for (const line of lines) processLine(line);
        });
        proc.stderr?.on("data", (chunk: string) => {
          currentResult.stderr += chunk;
        });
        proc.on("exit", (code, terminationSignal) => {
          exited = true;
          if (closed || settled) return;
          // If a descendant process (e.g. an MCP server or background command) still holds
          // stdout/stderr open after pi has already exited, do not hang waiting for "close".
          postExitTimer = setTimeout(() => {
            if (settled) return;
            if (buffer.trim()) {
              processLine(buffer);
              buffer = "";
            }
            killProcessTree("SIGTERM");
            proc.stdout?.destroy();
            proc.stderr?.destroy();
            finish({ code, signal: terminationSignal });
          }, postExitGraceMs);
        });
        proc.on("close", (code, terminationSignal) => {
          if (buffer.trim()) {
            processLine(buffer);
            buffer = "";
          }
          finish({ code, signal: terminationSignal });
        });
        proc.on("error", (error) => {
          finish({ code: null, signal: null, spawnError: error });
        });

        if (options.onSpawn && steerPath) {
          const file = steerPath;
          options.onSpawn({
            steer(text: string) {
              if (settled || closed) return false;
              const line = text.replace(/\s+/g, " ").trim();
              if (!line) return false;
              appendFileSync(file, `${line}\n`, { encoding: "utf8", mode: 0o600 });
              return true;
            },
          });
        }

        if (options.signal) {
          if (options.signal.aborted) abortProcess();
          else options.signal.addEventListener("abort", abortProcess, { once: true });
        }
      },
    );

    currentResult.exitCode = outcome.code;
    currentResult.terminationSignal = outcome.signal ?? undefined;
    currentResult.output = getFinalAssistantOutput(currentResult.messages);
    currentResult.durationMs = Date.now() - startedAt;

    if (wasAborted) {
      currentResult.status = "aborted";
      currentResult.errorMessage ||= "Review subagent was aborted.";
    } else if (outcome.spawnError) {
      currentResult.status = "failed";
      currentResult.errorMessage = `Failed to spawn reviewer subagent: ${outcome.spawnError.message}`;
    } else if (outcome.signal) {
      currentResult.status = "failed";
      currentResult.errorMessage ||= `Reviewer subagent terminated by signal ${outcome.signal}`;
    } else if (outcome.code !== 0) {
      currentResult.status = "failed";
      currentResult.errorMessage ||= `Reviewer subagent exited with code ${outcome.code}`;
    } else if (currentResult.stopReason === "aborted") {
      currentResult.status = "aborted";
    } else if (currentResult.stopReason === "error") {
      currentResult.status = "failed";
    } else {
      currentResult.status = "completed";
    }

    return currentResult;
  } finally {
    if (tmpPromptPath) {
      try {
        unlinkSync(tmpPromptPath);
      } catch {
        // Ignore cleanup failures
      }
    }
    if (tmpDir) {
      try {
        rmdirSync(tmpDir);
      } catch {
        // Ignore cleanup failures
      }
    }
  }
}

export function isInspectorToggleKey(data: string): boolean {
  return (
    data === "\x12" || // Ctrl+R
    data === "\x1b[114;5u" || // Kitty Ctrl+R (modifier 1 + 4)
    data === "\x1b[114;9u" // Kitty Super+R / Cmd+R (modifier 1 + 8)
  );
}

export interface ReviewInspectorEntryLike {
  targetSummary: string;
  turns: number;
  requestedModel?: string;
  resolvedModel?: string;
  isRouterModel?: boolean;
  skillName?: string;
  activity?: string;
  outputText?: string;
  messages?: readonly ReviewMessage[];
  status?: ReviewStatus;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function defaultVisibleWidth(text: string): number {
  return stripAnsi(text).length;
}

function ansiAwareTruncate(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  let visibleCount = 0;
  let result = "";
  const re = /(\x1b\[[0-9;]*m)|([^\x1b]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[1]) {
      result += match[1];
    } else if (match[2]) {
      const chars = match[2];
      for (const ch of chars) {
        if (visibleCount >= maxWidth) {
          result += "\x1b[0m";
          return result;
        }
        result += ch;
        visibleCount++;
      }
    }
  }
  return result;
}

export function wrapInspectorText(text: string, maxWidth: number): string[] {
  const safeWidth = Math.max(1, maxWidth);
  const sanitized = stripAnsi(text)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ");
  const result: string[] = [];
  for (const line of sanitized.split("\n")) {
    if (line.length <= safeWidth) {
      result.push(line);
      continue;
    }
    for (let i = 0; i < line.length; i += safeWidth) {
      result.push(line.slice(i, i + safeWidth));
    }
  }
  return result;
}

export interface FormatReviewInspectorLinesOptions {
  width: number;
  totalRows: number;
  entry?: ReviewInspectorEntryLike;
  scrollOffset: number;
  theme?: {
    fg: (color: string, text: string) => string;
    bold: (text: string) => string;
  };
  measureWidth?: (text: string) => number;
  truncate?: (text: string, maxWidth: number) => string;
}

export function formatInspectorToolCall(name: string, args: Record<string, unknown> = {}): string {
  if (name === "bash" && typeof args.command === "string") {
    const cmd = args.command.replace(/\s+/g, " ").trim();
    return `$ ${cmd.length > 120 ? `${cmd.slice(0, 120)}…` : cmd}`;
  }
  if (name === "read" && (args.path || args.file_path || args.file)) {
    return `read ${args.path || args.file_path || args.file}`;
  }
  if (name === "grep") {
    const pattern = args.pattern || args.query || args.regex;
    const path = args.path ? ` in ${args.path}` : "";
    if (pattern) return `grep /${pattern}/${path}`;
    return args.path ? `grep in ${args.path}` : "grep";
  }
  if (name === "find" || name === "glob") {
    const pattern = args.pattern || args.glob;
    const path = args.path ? ` in ${args.path}` : "";
    if (pattern) return `find ${pattern}${path}`;
    return args.path ? `find in ${args.path}` : "find";
  }
  if (name === "ls") {
    return `ls ${args.path || "."}`;
  }
  if (Object.keys(args).length === 0) return name;
  const mainArg = args.command ?? args.path ?? args.pattern ?? args.target ?? args.query;
  if (typeof mainArg === "string") {
    return `${name} ${mainArg.length > 120 ? `${mainArg.slice(0, 120)}…` : mainArg}`;
  }
  try {
    const json = JSON.stringify(args);
    return `${name} ${json.length > 120 ? `${json.slice(0, 120)}…` : json}`;
  } catch {
    return name;
  }
}

export function formatInspectorToolResult(parts: ReviewMessagePart[]): string {
  const textPart = parts.find((p) => p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0);
  if (!textPart || !textPart.text) return "✔ ok";
  const raw = textPart.text.trim();
  const isErr = /^(error|failed|exception)\b/i.test(raw);
  const icon = isErr ? "✖" : "✔";
  const lines = raw.split("\n");
  if (lines.length > 1) {
    return `${icon} ${isErr ? "error" : "ok"} (${lines.length} lines)`;
  }
  if (raw.length > 60) return `${icon} ${raw.slice(0, 60)}…`;
  return `${icon} ${raw || (isErr ? "error" : "ok")}`;
}

export function buildInspectorTimeline(entry: ReviewInspectorEntryLike): string[] {
  const lines: string[] = [];
  const messages = entry.messages ?? [];
  let toolIndex = 1;

  let lastAssistantIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistantIndex = i;
      break;
    }
  }

  if (messages.length > 0) {
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role === "assistant") {
        const isLastAssistantMessage = i === lastAssistantIndex;
        const toolCalls = msg.content.filter((p) => p.type === "toolCall");
        const textParts = msg.content.filter(
          (p) => p.type === "text" && typeof p.text === "string" && p.text.trim(),
        );

        if (textParts.length > 0 && (!isLastAssistantMessage || toolCalls.length > 0)) {
          for (const tp of textParts) {
            lines.push(`💭 ${tp.text!.trim()}`);
            lines.push("");
          }
        }

        for (const tc of toolCalls) {
          const desc = formatInspectorToolCall(tc.name || "tool", tc.arguments ?? {});
          lines.push(`⚙ [${toolIndex++}] ${desc}`);
        }
      } else if (msg.role === "toolResult") {
        const res = formatInspectorToolResult(msg.content);
        lines.push(`    ↳ ${res}`);
        lines.push("");
      }
    }
  } else if (entry.activity) {
    lines.push(`⚙ [1] ${entry.activity}`);
    lines.push("");
  }

  // Active status indicator if still running
  if (entry.status !== "completed" && entry.status !== "failed" && entry.status !== "aborted") {
    lines.push("◉ (reviewer subagent running...)");
    lines.push("");
  }

  // Final review findings / response if available
  const lastAssistantMsg = lastAssistantIndex !== -1 ? messages[lastAssistantIndex] : undefined;
  const lastAssistantHasToolCalls = lastAssistantMsg
    ? lastAssistantMsg.content.some((p) => p.type === "toolCall")
    : false;
  const lastAssistantHasText = lastAssistantMsg
    ? lastAssistantMsg.content.some(
        (p) => p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0,
      )
    : false;

  const finalOutput =
    lastAssistantMsg && !lastAssistantHasToolCalls && lastAssistantHasText
      ? getFinalAssistantOutput(messages)
      : entry.status === "completed" && !lastAssistantHasToolCalls
        ? entry.outputText || getFinalAssistantOutput(messages)
        : messages.length === 0
          ? entry.outputText
          : undefined;

  if (finalOutput && finalOutput.trim()) {
    lines.push("┄┄ Review Findings ┄┄");
    lines.push("");
    for (const line of finalOutput.trim().split("\n")) {
      lines.push(line);
    }
    lines.push("");
  }

  if (entry.status === "completed") {
    lines.push("✓ Review completed");
  } else if (entry.status === "failed") {
    lines.push("✗ Review failed");
  } else if (entry.status === "aborted") {
    lines.push("⏹ Review aborted");
  }

  return lines;
}

export function formatReviewInspectorLines(options: FormatReviewInspectorLinesOptions): {
  lines: string[];
  maxScroll: number;
  effectiveScroll: number;
} {
  const width = Math.max(1, options.width);
  const totalRows = Math.max(6, options.totalRows);
  const measure = options.measureWidth ?? defaultVisibleWidth;
  const truncate = options.truncate ?? ansiAwareTruncate;

  const t = options.theme ?? {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };

  const innerWidth = Math.max(0, width - 2);

  const padInside = (content: string, targetWidth: number): string => {
    if (targetWidth <= 0) return "";
    const vLen = measure(content);
    if (vLen >= targetWidth) return truncate(content, targetWidth);
    return content + " ".repeat(targetWidth - vLen);
  };

  if (!options.entry) {
    const emptyLines: string[] = [];
    const headerTitle = " Reviewer Inspector ";
    const truncHeader = truncate(headerTitle, Math.max(0, width - 4));
    const topFill = Math.max(0, width - 3 - measure(truncHeader));
    emptyLines.push(t.fg("toolTitle", t.bold("┌─")) + t.fg("toolTitle", t.bold(truncHeader)) + t.fg("toolTitle", t.bold("─".repeat(topFill) + "┐")));

    const msg = " No active reviews running. ";
    emptyLines.push(`│${padInside(t.fg("muted", msg), innerWidth)}│`);

    while (emptyLines.length < totalRows - 1) {
      emptyLines.push(`│${" ".repeat(innerWidth)}│`);
    }

    const footer = ` [${t.fg("accent", "Esc")} / ${t.fg("accent", "q")} / ${t.fg("accent", "Ctrl+R")}] Close `;
    const truncFooter = truncate(footer, Math.max(0, width - 4));
    const bottomFill = Math.max(0, width - 3 - measure(truncFooter));
    emptyLines.push(t.fg("dim", "└─") + truncFooter + t.fg("dim", "─".repeat(bottomFill) + "┘"));

    return {
      lines: emptyLines.map((l) => truncate(l, width)),
      maxScroll: 0,
      effectiveScroll: 0,
    };
  }

  const entry = options.entry;
  const safeTargetSummary = stripAnsi(entry.targetSummary).replace(/[\r\n\t]+/g, " ").trim();
  const modelDisplay = formatReviewModelDisplay(
    entry.requestedModel,
    entry.resolvedModel,
    entry.isRouterModel,
  );

  const lines: string[] = [];

  // 1. Top border
  const header = ` Reviewer Inspector: ${safeTargetSummary} · turn ${entry.turns} (${modelDisplay}${entry.skillName ? ` · ${entry.skillName}` : ""}) `;
  const truncHeader = truncate(header, Math.max(0, width - 4));
  const topFill = Math.max(0, width - 3 - measure(truncHeader));
  lines.push(t.fg("toolTitle", t.bold("┌─")) + t.fg("toolTitle", t.bold(truncHeader)) + t.fg("toolTitle", t.bold("─".repeat(topFill) + "┐")));

  // 2. Adaptive controls bar
  let controlsText: string;
  if (innerWidth >= 78) {
    controlsText = ` Controls: ${t.fg("accent", "Esc")}/${t.fg("accent", "q")}/${t.fg("accent", "Ctrl+R")} Close  ·  ${t.fg("accent", "↑/↓")}/${t.fg("accent", "j/k")}/${t.fg("accent", "PgUp/PgDn")} Scroll  ·  ${t.fg("error", "c")} Cancel `;
  } else if (innerWidth >= 50) {
    controlsText = ` Controls: ${t.fg("accent", "Esc")}/${t.fg("accent", "q")} Close  ·  ${t.fg("accent", "↑/↓")} Scroll  ·  ${t.fg("error", "c")} Cancel `;
  } else {
    controlsText = ` ${t.fg("accent", "Esc")} Close  ·  ${t.fg("accent", "↑/↓")} Scroll  ·  ${t.fg("error", "c")} Cancel `;
  }
  lines.push(`│${padInside(controlsText, innerWidth)}│`);

  // 3. Divider
  lines.push(t.fg("dim", "├" + "─".repeat(innerWidth) + "┤"));

  // 4. Unified Timeline (Tool calls in progress, thoughts, final findings)
  const timelineRaw = buildInspectorTimeline(entry).join("\n");
  const wrappedLines = wrapInspectorText(timelineRaw, Math.max(1, innerWidth - 2));

  const overheadRows = 4; // header (1) + controls (1) + divider (1) + footer (1)
  const viewHeight = Math.max(1, totalRows - overheadRows);
  const maxScroll = Math.max(0, wrappedLines.length - viewHeight);
  const effectiveScroll = Math.max(0, Math.min(Math.max(0, options.scrollOffset), maxScroll));

  for (let i = 0; i < viewHeight; i++) {
    const rawLine = wrappedLines[effectiveScroll + i] ?? "";
    const formatted = `  ${rawLine}`;
    lines.push(`│${padInside(formatted, innerWidth)}│`);
  }

  // 5. Footer
  const scrollPct = maxScroll > 0 ? ` [Scroll: ${Math.round((effectiveScroll / maxScroll) * 100)}%] ` : " [Live] ";
  const truncScrollPct = truncate(scrollPct, Math.max(0, width - 4));
  const footerFill = Math.max(0, width - 3 - measure(truncScrollPct));
  lines.push(t.fg("dim", "└─") + truncScrollPct + t.fg("dim", "─".repeat(footerFill) + "┘"));

  return {
    lines: lines.map((l) => truncate(l, width)),
    maxScroll,
    effectiveScroll,
  };
}
