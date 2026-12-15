import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatLiteLlmStatus,
  formatReviewerStatusPill,
  formatToggleStatus,
  stripAnsi,
  type StatusTheme,
} from "../extensions/lib/status-ui.ts";
import {
  buildReviewCompletions,
  buildReviewPrompt,
  extractForwardedExtensionArgs,
  findCodeReviewSkill,
  buildInspectorTimeline,
  formatInspectorToolCall,
  formatInspectorToolResult,
  formatReviewInspectorLines,
  wrapInspectorText,
  isInspectorToggleKey,
  formatReviewerStatus,
  formatReviewModelDisplay,
  formatReviewWidgetTail,
  loadPersistedReviewerModel,
  loadReviewerConfig,
  parseReviewCommand,
  resolveReviewerModelSpec,
  REVIEWER_SUBAGENT_ENV,
  runReviewSubagent,
  savePersistedReviewerModel,
  saveReviewerEnabled,
  stripFrontmatter,
  type SkillSummary,
} from "../extensions/lib/reviewer.ts";

test("persists and clears reviewer model in settings.json without clobbering other keys", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "settings.json");

  assert.equal(loadPersistedReviewerModel(file), undefined);

  await writeFile(file, JSON.stringify({ freehand: true, gitleaks: false }, null, 2));
  savePersistedReviewerModel(file, "anthropic/claude-opus-4-6");
  assert.equal(loadPersistedReviewerModel(file), "anthropic/claude-opus-4-6");

  const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  assert.equal(saved.freehand, true);
  assert.equal(saved.gitleaks, false);
  assert.deepEqual(saved.reviewer, { model: "anthropic/claude-opus-4-6" });

  // Clear model and verify empty reviewer block is removed cleanly.
  savePersistedReviewerModel(file, undefined);
  assert.equal(loadPersistedReviewerModel(file), undefined);
  const cleared = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  assert.equal(cleared.freehand, true);
  assert.equal("reviewer" in cleared, false);

  // Tolerates hand-edited string value.
  await writeFile(file, JSON.stringify({ reviewer: "openai/o3" }));
  assert.equal(loadPersistedReviewerModel(file), "openai/o3");
});

test("persists reviewer enabled separately from the model while preserving legacy settings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-toggle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "settings.json");
  assert.deepEqual(loadReviewerConfig(file), { enabled: true, model: undefined, thinking: undefined });

  await writeFile(file, JSON.stringify({ reviewer: "openai/o3", freehand: true }));
  saveReviewerEnabled(file, false);
  assert.deepEqual(loadReviewerConfig(file), { enabled: false, model: "openai/o3", thinking: undefined });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
    reviewer: { enabled: false, model: "openai/o3" }, freehand: true,
  });

  savePersistedReviewerModel(file, "anthropic/claude-opus-4-6");
  assert.deepEqual(loadReviewerConfig(file), { enabled: false, model: "anthropic/claude-opus-4-6", thinking: undefined });
  savePersistedReviewerModel(file, undefined);
  assert.deepEqual(loadReviewerConfig(file), { enabled: false, model: undefined, thinking: undefined });
  saveReviewerEnabled(file, true);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { reviewer: { enabled: true }, freehand: true });

  await writeFile(file, "{");
  assert.throws(() => saveReviewerEnabled(file, false));
  assert.equal(await readFile(file, "utf8"), "{");
});

test("completes reviewer toggles and model arguments like Advisor", () => {
  const models = () => [{ provider: "openai", id: "o3" }, { provider: "anthropic", id: "opus" }];
  const values = (prefix: string) => buildReviewCompletions(prefix, models)?.map((item) => item.value);
  assert.deepEqual(values("o"), ["on", "off"]);
  assert.deepEqual(values("mod"), ["model"]);
  assert.deepEqual(values("model"), ["model clear", "model openai/o3", "model anthropic/opus"]);
  assert.deepEqual(values("model "), values("model"));
  assert.deepEqual(values(" Model O3"), ["model openai/o3"]);
  assert.equal(values("staged notes"), undefined);
});

test("resolves reviewer model specs across provider/id, bare id, ambiguity, and auth status", () => {
  const available = [
    { provider: "anthropic", id: "claude-opus-4-6" },
    { provider: "litellm", id: "claude-opus-4-6" },
    { provider: "openrouter", id: "anthropic/claude-sonnet-4" },
    { provider: "openai", id: "o3" },
  ];
  const all = [...available, { provider: "google", id: "gemini-2.5-pro" }];

  assert.deepEqual(resolveReviewerModelSpec("anthropic/claude-opus-4-6", available, all), {
    ok: true,
    spec: "anthropic/claude-opus-4-6",
    provider: "anthropic",
    id: "claude-opus-4-6",
    authConfigured: true,
  });

  // Unique bare id
  assert.deepEqual(resolveReviewerModelSpec("o3", available, all), {
    ok: true,
    spec: "openai/o3",
    provider: "openai",
    id: "o3",
    authConfigured: true,
  });

  // Model ID containing a slash
  assert.deepEqual(resolveReviewerModelSpec("anthropic/claude-sonnet-4", available, all), {
    ok: true,
    spec: "openrouter/anthropic/claude-sonnet-4",
    provider: "openrouter",
    id: "anthropic/claude-sonnet-4",
    authConfigured: true,
  });

  // Ambiguous bare id
  const ambiguous = resolveReviewerModelSpec("claude-opus-4-6", available, all);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /Ambiguous/);
  assert.match(ambiguous.error, /anthropic\/claude-opus-4-6/);
  assert.match(ambiguous.error, /litellm\/claude-opus-4-6/);

  // Known model without configured auth
  assert.deepEqual(resolveReviewerModelSpec("gemini-2.5-pro", available, all), {
    ok: true,
    spec: "google/gemini-2.5-pro",
    provider: "google",
    id: "gemini-2.5-pro",
    authConfigured: false,
  });

  // Unknown model with suggestions
  const missing = resolveReviewerModelSpec("opus", available, all);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not found/);
  assert.match(missing.error, /claude-opus-4-6/);
});

test("parses /review command actions without misinterpreting filenames starting with model", () => {
  assert.deepEqual(parseReviewCommand(""), { type: "interactive" });
  assert.deepEqual(parseReviewCommand("   "), { type: "interactive" });
  assert.deepEqual(parseReviewCommand("status"), { type: "status" });
  assert.deepEqual(parseReviewCommand("on"), { type: "toggle", enabled: true });
  assert.deepEqual(parseReviewCommand(" OFF "), { type: "toggle", enabled: false });
  assert.deepEqual(parseReviewCommand("off src/index.ts"), { type: "review", target: "off src/index.ts" });
  assert.deepEqual(parseReviewCommand("help"), { type: "help" });
  assert.deepEqual(parseReviewCommand("view"), { type: "view" });
  assert.deepEqual(parseReviewCommand("inspect"), { type: "view" });
  assert.deepEqual(parseReviewCommand("view src/index.ts"), { type: "review", target: "view src/index.ts" });
  assert.deepEqual(parseReviewCommand("--help"), { type: "help" });
  assert.deepEqual(parseReviewCommand("model"), { type: "model-interactive" });
  assert.deepEqual(parseReviewCommand("model clear"), { type: "model-clear" });
  assert.deepEqual(parseReviewCommand("model default"), { type: "model-clear" });
  assert.deepEqual(parseReviewCommand("model anthropic/claude-opus-4-6"), {
    type: "model-set",
    spec: "anthropic/claude-opus-4-6",
  });
  assert.deepEqual(parseReviewCommand("model.ts"), { type: "review", target: "model.ts" });
  assert.deepEqual(parseReviewCommand("models/user.ts check validation"), {
    type: "review",
    target: "models/user.ts check validation",
  });
  assert.deepEqual(parseReviewCommand("pr 42 focus on auth"), {
    type: "review",
    target: "pr 42 focus on auth",
  });
});

test("finds code-review skills accurately without false positives from unrelated skills", () => {
  const unrelated: SkillSummary[] = [
    {
      name: "good-css",
      description: "Use whenever you write, edit or review styles in any form.",
      filePath: "/skills/good-css/SKILL.md",
      baseDir: "/skills/good-css",
      scope: "user",
    },
    {
      name: "slo-optimize",
      description: "Analyzes Grafana SLO timeline trends: objective tuning, alerting sensitivity review.",
      filePath: "/skills/slo-optimize/SKILL.md",
      baseDir: "/skills/slo-optimize",
      scope: "user",
    },
    {
      name: "plan-orchestrator",
      description: "Orchestrate full plan execution with per-slice code review and final changeset review.",
      filePath: "/skills/plan-orchestrator/SKILL.md",
      baseDir: "/skills/plan-orchestrator",
      scope: "user",
    },
    {
      name: "ripwire-security-scan",
      description: "Security review: vet an untrusted SKILL.md or audit untrusted input paths.",
      filePath: "/skills/ripwire-security-scan/SKILL.md",
      baseDir: "/skills/ripwire-security-scan",
      scope: "user",
    },
  ];
  assert.equal(findCodeReviewSkill(unrelated), undefined);

  const userCodeReview: SkillSummary = {
    name: "code-review",
    description: "Run a structured code review after finishing work on an issue.",
    filePath: "/user/skills/code-review/SKILL.md",
    baseDir: "/user/skills/code-review",
    scope: "user",
  };
  const projectCodeReview: SkillSummary = {
    name: "code-review",
    description: "Project-specific code review checklist.",
    filePath: "/repo/.pi/skills/code-review/SKILL.md",
    baseDir: "/repo/.pi/skills/code-review",
    scope: "project",
  };

  assert.equal(findCodeReviewSkill([...unrelated, userCodeReview])?.filePath, userCodeReview.filePath);
  assert.equal(
    findCodeReviewSkill([...unrelated, userCodeReview, projectCodeReview])?.filePath,
    projectCodeReview.filePath,
  );

  const customPrSkill: SkillSummary = {
    name: "team-pr-review",
    description: "Reviews pull requests according to team standards.",
    filePath: "/repo/.agents/skills/team-pr-review/SKILL.md",
    baseDir: "/repo/.agents/skills/team-pr-review",
    scope: "project",
  };
  assert.equal(findCodeReviewSkill([...unrelated, customPrSkill])?.name, "team-pr-review");
});

test("builds target-specific prompts and prefers code-review skill over fallback prompt", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-prompt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fallback = "FALLBACK_GUIDELINES_SENTINEL";

  const staged = buildReviewPrompt({ target: "staged check error handling", basePrompt: fallback });
  assert.equal(staged.useFallbackSystemPrompt, true);
  assert.match(staged.taskPrompt, /git diff --cached/);
  assert.match(staged.taskPrompt, /check error handling/);
  assert.match(staged.taskPrompt, /FALLBACK_GUIDELINES_SENTINEL/);

  const pr = buildReviewPrompt({ target: "pr #123 security focus", basePrompt: fallback });
  assert.match(pr.taskPrompt, /gh pr view 123/);
  assert.match(pr.taskPrompt, /gh pr diff 123/);
  assert.match(pr.taskPrompt, /security focus/);

  const commitRange = buildReviewPrompt({ target: "commit main..HEAD", focus: "API compat", basePrompt: fallback });
  assert.match(commitRange.taskPrompt, /git diff main\.\.HEAD/);
  assert.match(commitRange.taskPrompt, /API compat/);

  // With a code-review skill installed, embed skill content (frontmatter stripped) and skip fallback prompt.
  const skillDir = join(dir, "code-review");
  await mkdir(skillDir, { recursive: true });
  const skillFile = join(skillDir, "SKILL.md");
  await writeFile(
    skillFile,
    "---\nname: code-review\ndescription: Structured code review\n---\n\n# Custom Code Review Skill\nFollow pipeline.md.\n",
  );

  const withSkill = buildReviewPrompt({
    target: "unstaged",
    basePrompt: fallback,
    reviewSkill: {
      name: "code-review",
      description: "Structured code review",
      filePath: skillFile,
      baseDir: skillDir,
    },
  });
  assert.equal(withSkill.useFallbackSystemPrompt, false);
  assert.match(withSkill.taskPrompt, /<skill name="code-review"/);
  assert.match(withSkill.taskPrompt, /# Custom Code Review Skill/);
  assert.doesNotMatch(withSkill.taskPrompt, /name: code-review\ndescription:/);
  assert.doesNotMatch(withSkill.taskPrompt, /FALLBACK_GUIDELINES_SENTINEL/);
  assert.equal(stripFrontmatter("---\na: 1\n---\n\nbody"), "body");
});

test("extracts forwarded extension and skill CLI arguments and formats footer status", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-argv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const extFile = join(dir, "ext.ts");
  await writeFile(extFile, "export default function () {}");

  const forwarded = extractForwardedExtensionArgs(
    ["node", "pi", "-ne", "-e", "ext.ts", "--extension=/abs/other.ts", "-ns", "--skill", "ext.ts"],
    dir,
  );
  assert.deepEqual(forwarded, ["--no-extensions", "-e", extFile, "-e", "/abs/other.ts", "--no-skills", "--skill", extFile]);

  assert.equal(formatReviewerStatus(undefined, 0), "Reviewer: session");
  assert.equal(formatReviewerStatus("anthropic/claude-opus-4-6", 0), "Reviewer: claude-opus-4-6");
  assert.equal(formatReviewerStatus("anthropic/claude-opus-4-6", 1), "Reviewer: reviewing…");
  assert.equal(formatReviewerStatus("anthropic/claude-opus-4-6", 2), "Reviewer: reviewing (2)…");

  // Routed auto models show the chosen model in footer status and model display.
  assert.equal(formatReviewModelDisplay("litellm/auto", "litellm/auto", true), "auto");
  assert.equal(formatReviewModelDisplay("litellm/auto", "litellm/claude-sonnet-4", true), "auto → claude-sonnet-4");
  assert.equal(formatReviewModelDisplay("litellm/claude-sonnet-4", "litellm/claude-sonnet-4", false), "claude-sonnet-4");

  assert.equal(
    formatReviewerStatus("litellm/auto", 1, [{ requestedModel: "litellm/auto", resolvedModel: "litellm/auto", isRouterModel: true }]),
    "Reviewer: reviewing (auto)…",
  );
  assert.equal(
    formatReviewerStatus("litellm/auto", 1, [{ requestedModel: "litellm/auto", resolvedModel: "litellm/claude-sonnet-4", isRouterModel: true }]),
    "Reviewer: reviewing (auto → claude-sonnet-4)…",
  );
  assert.equal(
    formatReviewerStatus("litellm/auto", 2, [
      { requestedModel: "litellm/auto", resolvedModel: "litellm/claude-sonnet-4", isRouterModel: true },
      { requestedModel: "litellm/auto", resolvedModel: "litellm/claude-sonnet-4", isRouterModel: true },
    ]),
    "Reviewer: reviewing (2 · auto → claude-sonnet-4)…",
  );

  // Cancel command parsing does not hijack free-form targets starting with cancel/stop.
  assert.deepEqual(parseReviewCommand("cancel"), { type: "cancel" });
  assert.deepEqual(parseReviewCommand("stop"), { type: "cancel" });
  assert.deepEqual(parseReviewCommand("cancel src/foo.ts"), { type: "review", target: "cancel src/foo.ts" });
});

test("runReviewSubagent streams NDJSON events, sets recursion guard env, and supports abort", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakePi = join(dir, "fake-pi.mjs");
  await writeFile(
    fakePi,
    `
    const args = process.argv.slice(2);
    const guard = process.env.${REVIEWER_SUBAGENT_ENV};
    if (args.includes("--model")) {
      const idx = args.indexOf("--model");
      const model = args[idx + 1];
      const msg = {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "mock",
          model,
          stopReason: "stop",
          usage: { input: 120, output: 45, cacheRead: 0, cacheWrite: 0, totalTokens: 165, cost: { total: 0.002 } },
          content: [{ type: "text", text: "Verdict: Approve (guard=" + guard + ", model=" + model + ")" }],
        },
      };
      process.stdout.write(JSON.stringify(msg) + "\\n");
    }
    `,
  );

  const updates: number[] = [];
  const res = await runReviewSubagent({
    target: "staged",
    basePrompt: "Review carefully.",
    cwd: dir,
    model: "mock/reviewer-1",
    piCommand: { command: process.execPath, args: [fakePi] },
    onUpdate: (snap) => updates.push(snap.usage.turns),
  });

  assert.equal(res.status, "completed");
  assert.equal(res.usage.turns, 1);
  assert.equal(res.usage.input, 120);
  assert.equal(res.usage.output, 45);
  assert.match(res.output, /guard=1/);
  assert.match(res.output, /model=mock\/reviewer-1/);
  assert.ok(updates.length >= 2);

  // Pre-aborted signal returns aborted immediately without spawning.
  const ac = new AbortController();
  ac.abort();
  const aborted = await runReviewSubagent({
    target: "staged",
    basePrompt: "Review carefully.",
    cwd: dir,
    signal: ac.signal,
    piCommand: { command: process.execPath, args: [fakePi] },
  });
  assert.equal(aborted.status, "aborted");

  // Missing cwd fails cleanly.
  const badCwd = await runReviewSubagent({
    target: "staged",
    basePrompt: "Review carefully.",
    cwd: join(dir, "does-not-exist"),
    piCommand: { command: process.execPath, args: [fakePi] },
  });
  assert.equal(badCwd.status, "failed");
  assert.match(badCwd.errorMessage ?? "", /does not exist/);
});

test("runReviewSubagent exposes a steering handle that reaches the subagent", { timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-steer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const seenFile = join(dir, "steer-seen.txt");
  const fakePi = join(dir, "fake-pi-steer.mjs");
  await writeFile(
    fakePi,
    `
    import { readFileSync, writeFileSync } from "node:fs";
    const steerFile = process.env.PI_REVIEW_STEER_FILE;
    setTimeout(() => {
      let data = "";
      try { data = readFileSync(steerFile, "utf8"); } catch {}
      writeFileSync(process.env.STEER_SEEN_FILE, data);
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          usage: { input: 1, output: 1 },
          content: [{ type: "text", text: "done" }],
        },
      }) + "\\n");
      process.exit(0);
    }, 400);
    `,
  );

  let steered = false;
  const res = await runReviewSubagent({
    target: "staged",
    basePrompt: "Review carefully.",
    cwd: dir,
    env: { ...process.env, STEER_SEEN_FILE: seenFile },
    piCommand: { command: process.execPath, args: [fakePi] },
    onSpawn: (handle) => {
      steered = handle.steer("focus on the auth branch");
    },
  });

  assert.equal(res.status, "completed");
  assert.equal(steered, true, "onSpawn should hand out a live steering handle");
  assert.match(await readFile(seenFile, "utf8"), /focus on the auth branch/);
});

test("runReviewSubagent captures routed model on message_start and does not hang on leaked child stdout", { timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-routed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakePi = join(dir, "fake-pi-routed.mjs");
  await writeFile(
    fakePi,
    `
    import { spawn } from "node:child_process";
    // Emit message_start with the concrete model picked by a router before message_end.
    process.stdout.write(JSON.stringify({
      type: "message_start",
      message: { role: "assistant", provider: "litellm", model: "picked-model", content: [] },
    }) + "\\n");

    // Spawn a descendant that inherits stdout/stderr and sleeps to simulate a leaked MCP/child process.
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: ["ignore", 1, 2],
    });
    sleeper.unref();

    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "litellm",
          model: "picked-model",
          stopReason: "stop",
          usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 70, cost: { total: 0.001 } },
          content: [{ type: "text", text: "Verdict: Approve" }],
        },
      }) + "\\n");
      process.exit(0);
    }, 30);
    `,
  );

  const seenModels: Array<{ turns: number; model: string | undefined }> = [];
  const res = await runReviewSubagent({
    target: "staged",
    basePrompt: "Review carefully.",
    cwd: dir,
    model: "litellm/auto",
    piCommand: { command: process.execPath, args: [fakePi] },
    postExitCloseGraceMs: 100,
    onUpdate: (snap) => seenModels.push({ turns: snap.usage.turns, model: snap.model }),
  });

  assert.equal(res.status, "completed");
  assert.equal(res.requestedModel, "litellm/auto");
  assert.equal(res.model, "litellm/picked-model");
  assert.ok(
    seenModels.some((entry) => entry.turns === 0 && entry.model === "litellm/picked-model"),
    `expected routed model update on message_start before message_end, got: ${JSON.stringify(seenModels)}`,
  );
});

test("status-ui formats themed pills cleanly for FreeHand, Gitleaks, LiteLLM, and Reviewer", () => {
  const mockTheme: StatusTheme = {
    fg: (color, text) => `<fg:${color}>${text}</fg>`,
    bg: (color, text) => `<bg:${color}>${text}</bg>`,
    bold: (text) => `<b>${text}</b>`,
  };
  const stripTags = (s: string) => s.replace(/<\/?[^>]+>/g, "").trim();

  const fhOn = formatToggleStatus(mockTheme, "FreeHand", true);
  assert.equal(stripTags(fhOn), "● FreeHand on");
  assert.match(fhOn, /<bg:toolPendingBg>/);
  assert.match(fhOn, /<fg:success>●<\/fg>/);

  const fhOff = formatToggleStatus(mockTheme, "FreeHand", false);
  assert.equal(stripTags(fhOff), "○ FreeHand off");
  assert.match(fhOff, /<fg:dim>○<\/fg>/);

  const llmRouted = formatLiteLlmStatus(mockTheme, { kind: "routed", id: "gemini-3-flash", fallback: false });
  assert.equal(stripTags(llmRouted), "⇄ LiteLLM auto → gemini-3-flash");
  assert.match(llmRouted, /<fg:accent>auto<\/fg>/);

  const llmFallback = formatLiteLlmStatus(mockTheme, { kind: "routed", id: "claude-sonnet", fallback: true });
  assert.equal(stripTags(llmFallback), "⇄ LiteLLM auto → claude-sonnet (fallback)");
  assert.match(llmFallback, /<bg:searchMatchBg>/);
  assert.match(llmFallback, /<fg:warning>\(fallback\)<\/fg>/);

  const revIdle = formatReviewerStatusPill(mockTheme, "litellm/auto", 0);
  assert.equal(stripTags(revIdle), "◎ Reviewer auto");

  const revActive = formatReviewerStatusPill(mockTheme, "litellm/auto", 1, [
    { requestedModel: "litellm/auto", resolvedModel: "litellm/claude-opus-4", isRouterModel: true },
  ]);
  assert.equal(stripTags(revActive), "◉ Reviewer reviewing (auto → claude-opus-4)…");
  assert.match(revActive, /<bg:customMessageBg>/);
  assert.match(revActive, /<fg:warning>◉<\/fg>/);

  assert.equal(stripAnsi("\x1b[38;5;2mhello\x1b[39m"), "hello");
});

test("formatReviewWidgetTail drops trailing blank lines, keeps the newest lines, and truncates wide lines", () => {
  const text = "first\nsecond\nthird\n\n\n";
  assert.deepEqual(formatReviewWidgetTail(text, 2, 120), ["second", "third"]);
  assert.deepEqual(formatReviewWidgetTail("", 5, 120), []);
  const wide = "x".repeat(20);
  assert.deepEqual(formatReviewWidgetTail(wide, 3, 10), ["x".repeat(9) + "…"]);
  assert.deepEqual(formatReviewWidgetTail("a\nb", 0, 10), []);
});

test("isInspectorToggleKey matches Ctrl+R and Kitty Super/Ctrl+R while rejecting other keys", () => {
  assert.equal(isInspectorToggleKey("\x12"), true); // Ctrl+R
  assert.equal(isInspectorToggleKey("\x1b[114;5u"), true); // Kitty Ctrl+R
  assert.equal(isInspectorToggleKey("\x1b[114;9u"), true); // Kitty Super+R / Cmd+R

  // Must not match Alt+R (1 + 2 = 3) or regular keys
  assert.equal(isInspectorToggleKey("\x1b[114;3u"), false);
  assert.equal(isInspectorToggleKey("r"), false);
  assert.equal(isInspectorToggleKey("\x1b"), false);
  assert.equal(isInspectorToggleKey("q"), false);
});

test("wrapInspectorText handles \r\n, tabs, ANSI sequences, and wrapping", () => {
  const input = "short line\r\n\tindented line\n\x1b[32mcolored\x1b[0m " + "x".repeat(25);
  const wrapped = wrapInspectorText(input, 20);
  assert.equal(wrapped[0], "short line");
  assert.equal(wrapped[1], "  indented line");
  assert.equal(wrapped[2], "colored " + "x".repeat(12));
  assert.equal(wrapped[3], "x".repeat(13));
});

test("formatReviewInspectorLines renders empty state and active review state cleanly with ANSI theme", () => {
  const ansiTheme = {
    fg: (color: string, t: string) => `\x1b[36m${t}\x1b[0m`,
    bold: (t: string) => `\x1b[1m${t}\x1b[0m`,
  };

  // Empty state
  const empty = formatReviewInspectorLines({
    width: 80,
    totalRows: 12,
    scrollOffset: 0,
    theme: ansiTheme,
  });
  assert.equal(empty.lines.length, 12);
  assert.ok(empty.lines[0].includes("Reviewer Inspector"));
  assert.ok(empty.lines[1].includes("No active reviews running"));
  assert.equal(empty.maxScroll, 0);

  // Active review state on standard 80-column terminal
  const active = formatReviewInspectorLines({
    width: 80,
    totalRows: 14,
    scrollOffset: -5, // Negative scroll offset should clamp to 0
    theme: ansiTheme,
    entry: {
      targetSummary: "uncommitted",
      turns: 2,
      requestedModel: "anthropic/claude-3-5-sonnet",
      activity: "reading src/index.ts",
      outputText: "Line 1\r\n\tLine 2\r\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8\nLine 9\nLine 10",
      status: "completed",
    },
  });
  assert.equal(active.lines.length, 14);
  assert.ok(active.lines[0].includes("uncommitted"));
  assert.ok(active.lines[1].includes("Controls:"));
  assert.ok(active.lines[1].includes("\x1b[36mEsc\x1b[0m")); // Colors preserved
  assert.ok(active.lines.some((l) => l.includes("reading src/index.ts")));
  assert.equal(active.effectiveScroll, 0);
  assert.ok(active.maxScroll > 0);

  // Clamp scrollOffset high
  const scrolled = formatReviewInspectorLines({
    width: 60,
    totalRows: 14,
    scrollOffset: 9999,
    entry: {
      targetSummary: "staged",
      turns: 1,
      outputText: "A\nB\nC",
    },
  });
  assert.equal(scrolled.effectiveScroll, scrolled.maxScroll);
});

test("buildInspectorTimeline formats sequential tool calls and final review response", () => {
  const timeline = buildInspectorTimeline({
    targetSummary: "uncommitted",
    turns: 3,
    messages: [
      {
        role: "assistant",
        content: [
          { type: "toolCall", name: "bash", arguments: { command: "git status" } },
        ],
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "M extensions/reviewer.ts" }],
      },
      {
        role: "assistant",
        content: [
          { type: "toolCall", name: "read", arguments: { path: "extensions/reviewer.ts" } },
        ],
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "Line 1\nLine 2\nLine 3" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "### Verdict: APPROVE\nLooks great!" }],
      },
    ],
    status: "completed",
  });

  const fullText = timeline.join("\n");
  assert.ok(fullText.includes("$ git status"));
  assert.ok(fullText.includes("read extensions/reviewer.ts"));
  assert.ok(fullText.includes("✔ ok (3 lines)"));
  assert.ok(fullText.includes("Review Findings"));
  assert.ok(fullText.includes("Verdict: APPROVE"));
  assert.ok(fullText.includes("✓ Review completed"));
});

test("formatInspectorToolCall formats tool names and arguments accurately", () => {
  assert.equal(formatInspectorToolCall("bash", { command: "git diff" }), "$ git diff");
  assert.equal(formatInspectorToolCall("bash", { command: "git diff " + "a".repeat(150) }), "$ " + ("git diff " + "a".repeat(150)).slice(0, 120) + "…");
  assert.equal(formatInspectorToolCall("read", { path: "src/app.ts" }), "read src/app.ts");
  assert.equal(formatInspectorToolCall("grep", { pattern: "TODO", path: "src" }), "grep /TODO/ in src");
  assert.equal(formatInspectorToolCall("grep", { path: "src" }), "grep in src");
  assert.equal(formatInspectorToolCall("find", { pattern: "*.ts", path: "tests" }), "find *.ts in tests");
  assert.equal(formatInspectorToolCall("ls", { path: "docs" }), "ls docs");
  assert.equal(formatInspectorToolCall("custom", {}), "custom");
  assert.equal(formatInspectorToolCall("unknown", { foo: "bar" }), "unknown {\"foo\":\"bar\"}");
});

test("formatInspectorToolResult formats single, multiline, empty results, and errors", () => {
  assert.equal(formatInspectorToolResult([]), "✔ ok");
  assert.equal(formatInspectorToolResult([{ type: "text", text: "single line" }]), "✔ single line");
  assert.equal(formatInspectorToolResult([{ type: "text", text: "line 1\nline 2\nline 3" }]), "✔ ok (3 lines)");
  assert.equal(formatInspectorToolResult([{ type: "text", text: "x".repeat(100) }]), "✔ " + "x".repeat(60) + "…");
  assert.equal(formatInspectorToolResult([{ type: "text", text: "Error: command failed" }]), "✖ Error: command failed");
});

test("buildInspectorTimeline handles intermediate thoughts and running status", () => {
  const timeline = buildInspectorTimeline({
    targetSummary: "staged",
    turns: 1,
    messages: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking changes" },
          { type: "toolCall", name: "bash", arguments: { command: "git status" } },
        ],
      },
    ],
    status: "running",
  });
  const text = timeline.join("\n");
  assert.ok(text.includes("💭 Checking changes"));
  assert.ok(text.includes("⚙ [1] $ git status"));
  assert.ok(text.includes("◉ (reviewer subagent running...)"));
});

test("buildInspectorTimeline includes final review output even when assistant message has thinking parts", () => {
  const timeline = buildInspectorTimeline({
    targetSummary: "staged",
    turns: 2,
    messages: [
      {
        role: "assistant",
        content: [
          { type: "toolCall", name: "bash", arguments: { command: "git diff" } },
        ],
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "diff content" }],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "Let me ponder the architecture..." },
          { type: "text", text: "### Verdict: APPROVE\nAll changes look solid." },
        ],
      },
    ],
    status: "running",
  });
  const fullText = timeline.join("\n");
  assert.ok(fullText.includes("Review Findings"));
  assert.ok(fullText.includes("Verdict: APPROVE"));
});

test("buildInspectorTimeline handles failed and aborted statuses", () => {
  const failed = buildInspectorTimeline({
    targetSummary: "staged",
    turns: 1,
    status: "failed",
  });
  assert.ok(failed.includes("✗ Review failed"));

  const aborted = buildInspectorTimeline({
    targetSummary: "staged",
    turns: 1,
    status: "aborted",
  });
  assert.ok(aborted.includes("⏹ Review aborted"));
});
