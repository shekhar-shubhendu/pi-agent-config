import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { resolveReviewerModelSpec } from "../model-list.ts";
import { selectModel } from "../model-picker.ts";
import { setMemoryLearnerModel, setMemorySetting, type memorySettingsPaths, type MemorySettings } from "./config.ts";
import { confirmAction, forgetMemory, writeMemory, type Access } from "./operations.ts";
import { cleanText, memoryId, validateCandidate, type Memory, type Source } from "./records.ts";
import { serializeRecall } from "./retrieval.ts";

const COMMANDS = [
  "on", "off", "inherit", "global on", "global off", "auto on", "auto off", "model", "model reset",
  "learn", "bootstrap", "bootstrap-deep", "remember", "list", "search", "recall", "show", "edit", "forget", "pin", "unpin", "clear", "stats", "export", "export json", "export markdown",
];

export const memoryCompletions = (prefix: string) => COMMANDS.filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
const HELP = "Use /memory on|off|inherit, global on|off, auto on|off, model [<provider/model>|reset], remember <text>, learn [topic], bootstrap|bootstrap-deep, list, search|recall <query>, show|edit|forget|pin|unpin <id>, clear, stats, or export [json|markdown].";

export function memoryNotice(ctx: ExtensionCommandContext, text: string, type: "info" | "warning" | "error" = "info") {
  if (ctx.hasUI) ctx.ui.notify(text, type);
  else process.stderr.write(`${text}\n`); // Keep Pi's machine-readable stdout intact.
}

const expired = (memory: Memory) => memory.expiresAt !== null && Date.parse(memory.expiresAt) <= Date.now();

function summary(memory: Memory) {
  return `#${memory.id} ${memory.pinned ? "[pinned] " : ""}${expired(memory) ? "[expired] " : ""}${memory.category} · ${memory.key} — ${memory.content.replace(/\s+/g, " ").slice(0, 120)}`;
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
  learn(mode: "learn" | "bootstrap" | "bootstrap-deep", topic: string): Promise<void>;
}

export async function memoryCommand(args: string, state: CommandState) {
  const { ctx, access, paths, memoryDir, settings, refreshStatus } = state;
  const tell = (text: string) => memoryNotice(ctx, text);
  const [verb = ""] = args.trim().split(/\s+/);
  const value = args.trim().slice(verb.length).trim();
  if (!verb) {
    const { global, projectEnabled, enabled } = settings();
    return tell(`Memory: ${enabled ? (global.autoCapture ? "auto" : "on") : "off"} · global default ${global.enabled ? "on" : "off"} · project ${projectEnabled === undefined ? "inherit" : projectEnabled ? "on" : "off"} · recall ${global.autoRecall ? "on" : "off"}\n${HELP}`);
  }
  if (["on", "off", "inherit"].includes(verb) && !value) {
    setMemorySetting(paths, "project", "enabled", verb === "inherit" ? undefined : verb === "on");
    refreshStatus();
    return tell(`Project memory setting: ${verb}. Effective memory: ${settings().enabled ? "on" : "off"}.`);
  }
  if ((verb === "global" || verb === "auto") && (value === "on" || value === "off")) {
    setMemorySetting(paths, "global", verb === "auto" ? "autoCapture" : "enabled", value === "on");
    refreshStatus();
    return tell(`Global memory ${verb === "auto" ? "automatic learning" : "default"}: ${value}.`);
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
      const { store, config } = access.enabled();
      if (verb === "stats") return tell(`Project memory: ${store.count()}/${config.maxMemoriesPerProject} entries (${store.countExpired()} expired) · ${store.fts ? "FTS5" : "keyword fallback"} · recall up to ${config.maxRecallItems} entries / ${config.maxRecallTokens} tokens.`);
      const rows = store.list(30);
      return tell(rows.length ? `${rows.map(summary).join("\n")}${rows.length < store.count() ? "\nShowing first 30; use search or export for more." : ""}` : "No project memories.");
    }
    case "search":
    case "recall": {
      const query = cleanText(value, 2_000);
      const { store, config } = access.enabled();
      const results = store.search(query, verb === "search" ? 25 : config.maxRecallItems);
      if (!results.length) return tell("No matching project memories.");
      return tell(verb === "search" ? results.map(summary).join("\n") : serializeRecall(results, config) ?? "No matches fit the recall budget. Use /memory search or show.");
    }
    case "show":
    case "edit": {
      const { store } = access.enabled();
      const id = memoryId(value);
      const row = store.get(id);
      if (!row) throw new Error("Memory not found.");
      if (verb === "show") return tell(`#${id} · ${row.key} · ${row.category} · importance ${row.importance}${row.pinned ? " · pinned" : ""}\n${row.content}\nSource: ${row.sourceType} · updated ${row.updatedAt}${row.expiresAt ? ` · ${expired(row) ? "expired" : "expires"} ${row.expiresAt}` : ""}`);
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
      if (!reviewed.length) return tell("No project memories to clear.");
      if (!await confirmAction(access.confirm, "Clear project memory?", `Delete all ${reviewed.length} entries in this project, including pinned memories?`, access.signal)) return tell("Nothing deleted.");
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
