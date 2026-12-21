import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { frame, reportWidth } from "../report-frame.ts";
import type { IndexMemory } from "./store.ts";
import { checkpointContext, createCheckpoint } from "./checkpoints.ts";
import { consolidate } from "./consolidation.ts";
import { resolveReviewerModelSpec } from "../model-list.ts";
import { selectModel } from "../model-picker.ts";
import { setMemoryLearnerModel, setMemorySetting, type memorySettingsPaths, type MemoryConfig, type MemorySettings } from "./config.ts";
import { confirmAction, forgetMemory, writeMemory, type Access } from "./operations.ts";
import { cleanText, memoryId, validateCandidate, type Memory, type Source } from "./records.ts";
import type { SemanticResult } from "./semantic.ts";
import { checkpointReference, fullObservation, indexLine, recallSelection, type recentSelection, serializeRecall } from "./retrieval.ts";

const COMMANDS = [
  "on", "off", "inherit", "global on", "global off", "master on", "master off", "recall on", "recall off", "recent on", "recent off", "recent count", "auto on", "auto off", "model", "model reset",
  "learn", "learn --all", "timeline", "preview", "checkpoint", "checkpoints", "delete-checkpoint", "resume", "consolidate", "bootstrap", "bootstrap-deep", "remember", "list", "search", "recall", "show", "edit", "forget", "pin", "unpin", "clear", "stats", "export", "export json", "export markdown",
];

export const memoryCompletions = (prefix: string) => COMMANDS.filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
const HELP = "Use /memory on|off|inherit, global|master|auto|recall on|off, recent on|off|count <n>, model [<provider/model>|reset], remember <text>, learn [topic|--all], bootstrap|bootstrap-deep, list, search|recall <query>, preview [query], timeline <id>, checkpoint|checkpoints|resume [id]|delete-checkpoint <id>|consolidate, show|edit|forget|pin|unpin <id>, clear, stats, or export [json|markdown].";

export function memoryNotice(ctx: ExtensionCommandContext, text: string, type: "info" | "warning" | "error" = "info") {
  if (ctx.hasUI) ctx.ui.notify(text, type);
  else process.stderr.write(`${text}\n`); // Keep Pi's machine-readable stdout intact.
}

const expired = (memory: Memory) => memory.expiresAt !== null && Date.parse(memory.expiresAt) <= Date.now();

function summary(memory: Memory) {
  return `${indexLine(memory)}${memory.pinned ? " [pinned]" : ""}${expired(memory) ? " [expired]" : ""}${memory.archivedInto ? ` [archived into #${memory.archivedInto}]` : ""}`;
}

function previewRow(row: IndexMemory, rank?: string) {
  const type = row.type[0].toUpperCase() + row.type.slice(1);
  const label = [type, rank, row.pinned && "pinned"].filter(Boolean).join(" · ");
  const text = row.title === row.summary ? row.summary : `${row.title} — ${row.summary}`;
  return `#${row.id}  ${label}\n    ${text}`;
}

function showPreview(ctx: ExtensionCommandContext, lines: string[]) {
  const text = lines.join("\n");
  const width = reportWidth();
  if (ctx.mode !== "tui" || width < 2) return memoryNotice(ctx, text);
  const wrapped = text.split("\n").flatMap(line => {
    const indent = width > 6 && line.startsWith("    ") ? "    " : "";
    return wrapTextWithAnsi(line.slice(indent.length), width - indent.length).map(part => indent + part);
  });
  memoryNotice(ctx, frame(wrapped, visibleWidth));
}

function exportMemories(memoryDir: string, rows: Memory[], format: "json" | "markdown") {
  const dir = mkdtempSync(join(memoryDir, "export-"));
  const path = join(dir, format === "json" ? "project-memory.json" : "project-memory.md");
  const text = format === "json" ? JSON.stringify(rows, null, 2) + "\n" : "# Project memory\n\n" + rows.map(row =>
    `## #${row.id} ${row.key}\n\n${row.category} · importance ${row.importance}${row.pinned ? " · pinned" : ""} · updated ${row.updatedAt}\n\n` +
    row.content.split("\n").map(line => `    ${line}`).join("\n"),
  ).join("\n\n") + "\n";
  writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  return path;
}

interface CommandState {
  ctx: ExtensionCommandContext;
  access: Access;
  paths: ReturnType<typeof memorySettingsPaths>;
  memoryDir: string;
  settings(): MemorySettings;
  refreshStatus(): void;
  queueResume(id: number | undefined): void;
  pendingResume(): number | undefined;
  semantic(query: string): Promise<SemanticResult>;
  recent(config: MemoryConfig, excluded: ReadonlySet<number>): ReturnType<typeof recentSelection> | undefined;
  learn(mode: "learn" | "bootstrap" | "bootstrap-deep", topic: string): Promise<void>;
}

export async function memoryCommand(args: string, state: CommandState) {
  const { ctx, access, paths, memoryDir, settings, refreshStatus } = state;
  const tell = (text: string) => memoryNotice(ctx, text);
  const [verb = ""] = args.trim().split(/\s+/);
  const value = args.trim().slice(verb.length).trim();
  if (!verb) {
    const { global, projectEnabled, enabled } = settings();
    return tell(`Memory: ${enabled ? (global.autoCapture ? "auto" : "on") : "off"} · master ${global.masterEnabled ? "on" : "off"} · global default ${global.enabled ? "on" : "off"} · project ${projectEnabled === undefined ? "inherit" : projectEnabled ? "on" : "off"} · recall ${global.autoRecall ? "on" : "off"} · recent ${global.autoRecent ? "on" : "off"} (${global.recentCount})\n${HELP}`);
  }
  if (["on", "off", "inherit"].includes(verb) && !value) {
    setMemorySetting(paths, "project", "enabled", verb === "inherit" ? undefined : verb === "on");
    refreshStatus();
    return tell(`Project memory setting: ${verb}. Effective memory: ${settings().enabled ? "on" : "off"}.`);
  }
  const globalSwitches = { global: "enabled", master: "masterEnabled", auto: "autoCapture", recall: "autoRecall" } as const;
  if (Object.hasOwn(globalSwitches, verb) && (value === "on" || value === "off")) {
    setMemorySetting(paths, "global", globalSwitches[verb as keyof typeof globalSwitches], value === "on");
    refreshStatus();
    const labels = { global: "default", master: "master switch", auto: "automatic learning", recall: "automatic recall" } as const;
    return tell(`Global memory ${labels[verb as keyof typeof labels]}: ${value}.`);
  }
  if (verb === "recent") {
    if (value === "on" || value === "off") {
      setMemorySetting(paths, "global", "autoRecent", value === "on");
      refreshStatus();
      return tell(`Global recent memory: ${value}.`);
    }
    const count = /^count\s+(\d+)$/.exec(value)?.[1];
    if (count === undefined) throw new Error("Usage: /memory recent on|off|count <n> (1 to 25)");
    setMemorySetting(paths, "global", "recentCount", Number(count));
    refreshStatus();
    return tell(`Global recent memory count: ${Number(count)}.`);
  }
  if (verb === "model") {
    let spec: string | undefined;
    let authConfigured = true;
    if (!value) {
      const currentSpec = settings().global.learner.model ?? undefined;
      if (!ctx.hasUI) return tell(`Memory learner model: ${currentSpec ?? "session default"}.`);
      const picked = await selectModel(ctx, { title: "Select Memory learner model", currentSpec });
      if (picked.cancelled) return;
      ({ spec, authConfigured } = picked);
    } else if (value !== "reset") {
      const resolved = resolveReviewerModelSpec(value, ctx.modelRegistry.getAvailable(), ctx.modelRegistry.getAll());
      if (!resolved.ok) throw new Error(resolved.error);
      ({ spec, authConfigured } = resolved);
    }
    access.signal.throwIfAborted();
    setMemoryLearnerModel(paths, spec);
    const label = `Memory learner model: ${spec ?? "session default"}.`;
    return authConfigured ? tell(label) : memoryNotice(ctx, `${label} Provider authentication is not configured in Pi.`, "warning");
  }
  const source: Source = { type: "manual", session: ctx.sessionManager.getSessionId() };
  switch (verb) {
    case "bootstrap":
    case "bootstrap-deep":
      if (value) throw new Error(`Usage: /memory ${verb}`);
      // fall through to the shared idle check and review flow
    case "learn":
      if (!ctx.isIdle()) throw new Error("Wait until Pi is idle before starting Memory learning.");
      return state.learn(verb, value);
    case "remember": {
      const candidate = validateCandidate({ content: value });
      const result = await writeMemory(access, { candidate, source, authorize: "command" });
      refreshStatus();
      return tell(result.memory ? `${result.state === "duplicate" ? "Already remembered" : "Saved"} #${result.memory.id}: ${result.memory.content}` : "Nothing saved.");
    }
    case "stats":
    case "list": {
      if (value) break;
      if (verb === "stats" && !settings().enabled) return tell("Project memory: off. Storage not opened; use /memory for effective configuration.");
      const { store, config } = access.enabled();
      if (verb === "stats") {
        const stats = store.stats();
        return tell(`Project memory: ${store.count()}/${config.maxMemoriesPerProject} entries (${store.countExpired()} expired, ${stats.archived} archived) · ${config.autoCapture ? "automatic" : "manual"} · ${store.fts ? "FTS5" : "keyword fallback"}
Types: ${stats.counts.map(row => `${row.type} ${row.count}`).join(", ") || "none"} · checkpoints ${stats.checkpointCount} · database + WAL ${stats.databaseBytes} bytes
Last completed learning: ${stats.lastLearned ?? "none"} · automatic recall ${config.autoRecall ? "on" : "off"}, up to ${config.maxRecallItems} entries / ${config.maxRecallTokens} estimated tokens.`);
      }
      const rows = store.list(30);
      return tell(rows.length ? `${rows.map(summary).join("\n")}${rows.length < store.count() ? "\nShowing first 30; use search or export for more." : ""}` : "No project memories.");
    }
    case "search":
    case "recall": {
      const query = cleanText(value, 2_000);
      const { store, config } = access.enabled();
      const results = store.search(query, verb === "search" ? 25 : config.maxRecallItems);
      if (!results.length) return tell("No matching project memories.");
      return tell(verb === "search" ? results.map(indexLine).join("\n") : serializeRecall(results, config) ?? "No matches fit the recall budget. Use /memory search or show.");
    }
    case "timeline": {
      const { store } = access.enabled();
      const rows = store.timeline(memoryId(value));
      if (!rows) throw new Error("Memory not found.");
      const line = (row: typeof rows.anchor) => `${row.createdAt.slice(0, 10)} · ${indexLine(row)}`;
      return tell([...rows.before.map(line), `Anchor: ${line(rows.anchor)}`, ...rows.after.map(line)].join("\n"));
    }
    case "consolidate": {
      if (value) break;
      if (!ctx.isIdle()) throw new Error("Wait until Pi is idle before consolidating memories.");
      return consolidate(access, tell);
    }
    case "checkpoint": {
      if (value) break;
      if (!ctx.isIdle()) throw new Error("Wait until Pi is idle before creating a checkpoint.");
      return createCheckpoint(ctx, access, tell);
    }
    case "checkpoints": {
      if (value) break;
      const rows = access.enabled().store.listCheckpoints();
      return tell(rows.length ? rows.map(row => `#${row.id} | ${row.createdAt} | ${row.task}`).join("\n") : "No project checkpoints.");
    }
    case "delete-checkpoint": {
      const id = memoryId(value);
      if (!access.confirm) throw new Error("Deleting a checkpoint requires interactive approval.");
      const store = access.admin();
      const checkpoint = store.getCheckpoint(id);
      if (!checkpoint) throw new Error("Checkpoint not found in this project.");
      if (!await confirmAction(access.confirm, `Delete checkpoint #${id}?`, checkpointContext(checkpoint).text, access.signal)) return tell("Nothing deleted.");
      if (access.admin() !== store) throw new Error("Project changed since review; retry deletion.");
      access.signal.throwIfAborted();
      if (!store.deleteCheckpoint(id)) return tell("Checkpoint already deleted.");
      if (state.pendingResume() === id) state.queueResume(undefined);
      return tell(`Deleted checkpoint #${id}.`);
    }
    case "resume": {
      if (!ctx.isIdle()) throw new Error("Wait until Pi is idle before resuming a checkpoint.");
      const checkpoint = access.enabled().store.getCheckpoint(value ? memoryId(value) : undefined);
      if (!checkpoint) throw new Error("Checkpoint not found in this project.");
      state.queueResume(checkpoint.id);
      return tell(`Checkpoint #${checkpoint.id} queued for your next prompt. Verify the current working tree before continuing.\n${checkpointContext(checkpoint).text}`);
    }
    case "preview": {
      const query = value ? cleanText(value, 2_000) : undefined;
      const { enabled, global, projectEnabled } = settings();
      const project = projectEnabled === undefined ? "inherit" : projectEnabled ? "on" : "off";
      const mode = !enabled ? "Off" : global.autoCapture ? "Automatic" : "Manual";
      const lines = [
        "Memory Preview",
        `Mode       ${mode} · master ${global.masterEnabled ? "on" : "off"} · global default ${global.enabled ? "on" : "off"} · project ${project}`,
        `Recall     ${global.autoRecall ? "On" : "Off"} · ${global.maxRecallItems} items · ${global.maxRecallTokens.toLocaleString("en-US")} tokens per block`,
        `Recent     ${global.autoRecent ? "On" : "Off"} · ${global.recentCount} items`,
      ];
      if (!enabled || (!global.autoRecall && !global.autoRecent && state.pendingResume() === undefined)) {
        lines.push("", "No automatic injection.");
        return showPreview(ctx, lines);
      }
      const semantic = query && global.autoRecall && global.semanticRecall ? await state.semantic(query) : undefined;
      const { store, config } = access.enabled();
      const pending = state.pendingResume();
      const saved = pending === undefined ? undefined : store.getCheckpoint(pending);
      const checkpoint = saved && checkpointContext(saved);
      const budget = (used: number) => `    ${used.toLocaleString("en-US")} / ${config.maxRecallTokens.toLocaleString("en-US")} estimated tokens (UTF-8 byte budget)`;
      const hybrid = config.autoRecall && config.semanticRecall ? semantic : undefined;
      if (hybrid?.status === "fallback") lines.push("Semantic recall unavailable; using keyword results.");
      const selection = query && config.autoRecall ? recallSelection(store, query, config, checkpoint, hybrid?.hits) : undefined;
      const recent = state.recent(config, new Set(selection?.selected.map(row => row.id)));
      const reference = selection?.text ?? (checkpoint && checkpointReference(checkpoint, config.maxRecallTokens));
      if (checkpoint && reference) {
        lines.push("", `Checkpoint #${checkpoint.id}`, `    ${checkpoint.text.replaceAll("\n", "\n    ")}`);
        if (!selection) lines.push(`${budget(Buffer.byteLength(reference))} (explicit resume only)`);
      }
      if (selection) {
        const { selected, ranked, semanticRanks, estimatedTokens, budgetExcluded, excludedByRelevance } = selection;
        lines.push("", `Query Recall       ${selected.length} / ${config.maxRecallItems}`);
        for (const row of selected) {
          const semanticRank = semanticRanks.get(row.id);
          const rank = semanticRank !== undefined ? `semantic ${semanticRank.toFixed(2)}`
            : ranked.has(row.id) ? `${store.fts ? "FTS" : "keyword"} ${(ranked.get(row.id) ?? 0).toPrecision(3)}` : "not a query match";
          lines.push("", previewRow(row, rank));
        }
        if (excludedByRelevance) lines.push(`    ${excludedByRelevance} below relevance threshold`);
        if (budgetExcluded.length) lines.push(`    Over item/byte budget: ${budgetExcluded.join(", ")}`);
        lines.push(budget(estimatedTokens));
      }
      if (recent) {
        lines.push("", `Recent Memories    ${recent.selected.length} / ${config.recentCount}`);
        for (const row of recent.selected) lines.push("", previewRow(row));
        lines.push(budget(recent.estimatedTokens));
      } else if (config.autoRecent) lines.push("", "Recent snapshot unavailable.");
      if (!query && config.autoRecall) lines.push("", "Use /memory preview <query> to see ranked matches.");
      else if (!reference && !recent?.text) lines.push("", "No memory context would be injected.");
      return showPreview(ctx, lines);
    }
    case "show":
    case "edit": {
      const { store } = access.enabled();
      const id = memoryId(value);
      const row = store.get(id);
      if (!row) throw new Error("Memory not found.");
      if (verb === "show") return tell(fullObservation(row, store.mergedFrom(id)));
      if (!ctx.hasUI) throw new Error("Editing requires an interactive session.");
      const deadline = AbortSignal.timeout(5 * 60_000);
      const content = await ctx.ui.editor(`Edit memory #${id} · ${row.key}`, row.content);
      deadline.throwIfAborted();
      if (content === undefined) return tell("Edit cancelled.");
      const candidate = validateCandidate({ content }, row);
      // Keep the original revision rather than replacing concurrent edits.
      if (store.get(id)?.revision !== row.revision) throw new Error("Memory changed while editing; retry edit.");
      const result = await writeMemory(access, { candidate, source, id, authorize: "command" });
      return tell(result.state === "saved" ? `Updated #${id}: ${result.memory?.content}` : result.state === "duplicate" ? "Already remembered; no changes made." : "Edit cancelled.");
    }
    case "pin":
    case "unpin": {
      const id = memoryId(value);
      if (!access.enabled().store.pin(id, verb === "pin")) throw new Error("Memory not found.");
      return tell(`${verb === "pin" ? "Pinned" : "Unpinned"} #${id}.`);
    }
    case "forget": {
      const id = memoryId(value);
      const done = await forgetMemory(access, id, false);
      refreshStatus();
      return tell(done ? `Forgot #${id}.` : "Nothing deleted.");
    }
    case "clear": {
      if (value) break;
      if (!access.confirm) throw new Error("Clearing project memory requires interactive approval.");
      const store = access.admin();
      const reviewed = store.list(5_001);
      const retained = `Checkpoints retained: ${store.stats().checkpointCount}.`;
      if (!reviewed.length) return tell(`No project memories to clear. ${retained}`);
      if (!await confirmAction(access.confirm, "Clear project memory?", `Delete all ${reviewed.length} observations in this project, including pinned memories? ${retained}`, access.signal)) return tell("Nothing deleted.");
      if (access.admin() !== store) throw new Error("Project changed since review; retry clear.");
      access.signal.throwIfAborted();
      const count = store.clear(reviewed);
      refreshStatus();
      return tell(`Deleted ${count} project memories.`);
    }
    case "export": {
      if (value && value !== "json" && value !== "markdown") break;
      const rows = access.enabled().store.list(5_000);
      const path = exportMemories(memoryDir, rows, value === "markdown" ? "markdown" : "json");
      return tell(`Exported ${rows.length} project memories to ${path}`);
    }
  }
  throw new Error(HELP);
}
