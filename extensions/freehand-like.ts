/**
 * FreeHand-like mode for Pi.
 *
 * Makes Pi behave like the FreeHand harness (https://github.com/microsoft/FreeHand):
 *   - a tiny, purely descriptive system prompt with no rules,
 *   - a single `bash` tool (the model sets each command's `timeout` itself),
 *   - no automatic compaction (see .pi/settings.json),
 *   - a per-turn "meter" note the model sees (context tokens, cost, elapsed),
 *   - a `context` tool that lets the model prune its own history,
 *   - the session's skills and MCP servers, folded into the minimal prompt so
 *     replacing the normal system prompt does not hide either integration.
 *
 * Toggle the mode at runtime with `/freehand` (or `/freehand on|off|status`).
 * The toggle is persisted across sessions in `~/.pi/agent/settings.json`
 * (defaults to enabled).
 *
 * Load automatically from .pi/extensions/ (project-local) or with:
 *   pi -e .pi/extensions/freehand-like.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatSkillsForPrompt,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerTokenReport } from "./lib/token-report.ts";
import { formatToggleStatus } from "./lib/status-ui.ts";
import {
  readSettings,
  registerSettingValidator,
  settingWarnings,
  updateSetting,
  watchSettings,
  type SettingsResult,
} from "./lib/settings.ts";
import {
  CONTEXT_EDIT_LOG,
  decorateEditsForLog,
  digestEntries,
  entryText,
  formatContextMeter,
  formatEditBatches,
  listEntries,
  parseFreeHandSettings,
  planUndo,
  readEditBatches,
  serializeFreeHandSettings,
  validateContextEdits,
  type FreeHandSettings,
  type QueuedEdit,
  type SessionEntryLike,
} from "./lib/freehand.ts";

// FreeHand's model-facing prompt lives beside this extension so it can be edited
// without touching the harness code. `/reload` picks up changes.
const PROMPT = readFileSync(new URL("./freehand-like.md", import.meta.url), "utf8").trim();

const CONTEXT_TOOL = "context";
const METER_NOTE = "freehand-meter";
const MCP_PREFIX = "mcp__";
const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const SETTINGS_KEY = "freehand";

type McpConfig = Record<string, unknown>;

function projectSettingsPath(cwd: string): string {
  return join(cwd, ".pi", "settings.json");
}

/**
 * A project's `.pi/settings.json` wins over the global file when it sets
 * `freehand`, so the mode can be on everywhere but off in a repo that needs
 * `edit` (or the reverse).
 */
function loadFreeHandSettings(cwd?: string): FreeHandSettings {
  if (cwd) {
    const project = readSettings(projectSettingsPath(cwd));
    if (project[SETTINGS_KEY] !== undefined) return parseFreeHandSettings(project[SETTINGS_KEY]);
  }
  return parseFreeHandSettings(readSettings()[SETTINGS_KEY]);
}

/** Write back to whichever file currently owns `freehand`; global otherwise. */
function saveFreeHandSettings(settings: FreeHandSettings, cwd?: string): SettingsResult {
  const value = serializeFreeHandSettings(settings);
  if (cwd && readSettings(projectSettingsPath(cwd))[SETTINGS_KEY] !== undefined) {
    return updateSetting(SETTINGS_KEY, value, { path: projectSettingsPath(cwd) });
  }
  return updateSetting(SETTINGS_KEY, value);
}

registerSettingValidator(SETTINGS_KEY, (value) => {
  if (typeof value === "boolean") return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return 'must be true/false or an object such as { "enabled": true, "hideTools": ["read"] }';
  }
  const data = value as Record<string, unknown>;
  if (data.enabled !== undefined && typeof data.enabled !== "boolean") {
    return '"enabled" must be true or false';
  }
  if (data.hideTools !== undefined) {
    if (!Array.isArray(data.hideTools) || data.hideTools.some((name) => typeof name !== "string" || !name.trim())) {
      return '"hideTools" must be an array of tool names';
    }
  }
  return undefined;
});

/**
 * Read one mcp.json. Configuration errors are left to pi's built-in MCP loader;
 * this is only used to describe servers that have not connected yet.
 */
function readMcpJson(path: string): Record<string, McpConfig> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: unknown };
    if (!parsed || typeof parsed !== "object" || !parsed.mcpServers || typeof parsed.mcpServers !== "object") {
      return {};
    }
    return parsed.mcpServers as Record<string, McpConfig>;
  } catch {
    return {};
  }
}

/** Merge user and (trusted) project MCP entries by name, keeping pi's override rules. */
function configuredMcpServers(cwd: string, projectTrusted: boolean): Map<string, McpConfig> {
  const merged = new Map(Object.entries(readMcpJson(join(getAgentDir(), "mcp.json"))));
  if (projectTrusted) {
    for (const [name, config] of Object.entries(readMcpJson(join(cwd, ".pi", "mcp.json")))) {
      const base = merged.get(name);
      const replaces = config && typeof config === "object" && ("command" in config || "url" in config || "type" in config);
      merged.set(name, replaces || !base ? config : { ...base, ...config });
    }
  }
  return merged;
}

function serverFromToolName(toolName: string): string {
  const rest = toolName.slice(MCP_PREFIX.length);
  const separator = rest.indexOf("__");
  return separator === -1 ? rest : rest.slice(0, separator);
}

function exposuresOf(config: McpConfig): Set<string> {
  const exposures = new Set<string>();
  const exposure = typeof config.exposure === "string" ? config.exposure : "codemode";
  exposures.add(exposure === "codemode-deferred" ? "deferred" : exposure);
  if (config.toolExposure && typeof config.toolExposure === "object") {
    for (const value of Object.values(config.toolExposure as Record<string, unknown>)) {
      if (typeof value === "string") exposures.add(value === "codemode-deferred" ? "deferred" : value);
    }
  }
  return exposures;
}

function enabledMcpConfig(config: McpConfig): boolean {
  return config.enabled !== false;
}

/**
 * Describe configured and connected MCP servers without relying on pi's normal
 * `mcp_servers` prompt section, which a forced prompt would discard. It also
 * catches servers that are still connecting, using mcp.json and extension
 * registrations before their tools exist.
 */
function renderMcpSection(
  pi: ExtensionAPI,
  options: NormalizedBuildSystemPromptOptions,
  projectTrusted: boolean,
): string | undefined {
  type Group = {
    description?: string;
    configuredExposures: Set<string>;
    toolExposures: Set<string>;
    toolCount: number;
  };
  const groups = new Map<string, Group>();

  const addConfig = (name: string, config: McpConfig) => {
    if (!enabledMcpConfig(config)) return;
    const group = groups.get(name) ?? {
      configuredExposures: new Set<string>(),
      toolExposures: new Set<string>(),
      toolCount: 0,
    };
    for (const exposure of exposuresOf(config)) group.configuredExposures.add(exposure);
    if (!group.description && typeof config.description === "string" && config.description.trim()) {
      group.description = config.description.trim();
    }
    groups.set(name, group);
  };

  for (const [name, config] of configuredMcpServers(options.cwd, projectTrusted)) addConfig(name, config);
  for (const server of pi.getMcpServers()) {
    // A server in mcp.json takes precedence over an extension registration.
    if (!groups.has(server.name)) addConfig(server.name, server.config as unknown as McpConfig);
  }

  const allTools = pi.getAllTools();
  for (const tool of allTools) {
    if (!tool.name.startsWith(MCP_PREFIX)) continue;
    const namespace = tool.namespace?.name;
    const name = namespace?.startsWith(MCP_PREFIX) ? namespace.slice(MCP_PREFIX.length) : serverFromToolName(tool.name);
    const group = groups.get(name) ?? {
      configuredExposures: new Set<string>(),
      toolExposures: new Set<string>(),
      toolCount: 0,
    };
    group.toolExposures.add(tool.exposure);
    group.toolCount += 1;
    if (!group.description && tool.namespace?.description?.trim()) {
      group.description = tool.namespace.description.trim();
    }
    groups.set(name, group);
  }

  const lines: string[] = [];
  const reached = new Set<string>();
  for (const name of [...groups.keys()].sort()) {
    const group = groups.get(name)!;
    const exposureSet = group.toolExposures.size > 0 ? group.toolExposures : group.configuredExposures;
    const ways: string[] = [];
    if (exposureSet.has("direct") || exposureSet.has("model-only")) {
      ways.push("tools are declared to you");
      reached.add("direct");
    }
    if (exposureSet.has("codemode")) {
      ways.push("call its tools from codemode scripts (find them with searchTools())");
      reached.add("codemode");
    }
    if (exposureSet.has("deferred")) {
      ways.push("load its tools with tool_search");
      reached.add("tool_search");
    }
    if (ways.length === 0) continue;
    const description = group.description ? `: ${group.description}` : "";
    lines.push(`- ${name} (${ways.join("; ")})${description}`);
  }

  const resourceTools = MCP_RESOURCE_TOOLS.filter((name) => allTools.some((tool) => tool.name === name));
  if (lines.length === 0 && resourceTools.length === 0) {
    return options.sections.mcp_servers?.trim() || undefined;
  }

  const intro = ["MCP servers available this session."];
  if (reached.has("direct")) intro.push("Direct tools are declared with names beginning `mcp__`.");
  if (reached.has("codemode")) intro.push("Codemode tools are callable from codemode scripts.");
  if (reached.has("tool_search")) intro.push("Deferred tools can be loaded with `tool_search`.");
  if (resourceTools.length > 0) intro.push(`MCP resources: ${resourceTools.join(", ")}.`);
  return [...intro, ...lines].join("\n");
}

/** The FreeHand prompt plus the session resources we must not hide. */
function buildPrompt(
  pi: ExtensionAPI,
  options: NormalizedBuildSystemPromptOptions,
  projectTrusted: boolean,
): string {
  const parts = [PROMPT];
  const mcp = renderMcpSection(pi, options, projectTrusted);
  if (mcp) parts.push(`<mcp_servers>\n${mcp}\n</mcp_servers>`);

  const skills = formatSkillsForPrompt(options.skills ?? [], "bash").trim();
  if (skills) parts.push(`<skills>\n${skills}\n</skills>`);
  return parts.join("\n\n");
}

// Context edits queued by the `context` tool, applied at the end of the turn.
type ContextEdit = QueuedEdit;

export default function (pi: ExtensionAPI) {
  registerTokenReport(pi);
  const edits: ContextEdit[] = [];
  let startedAt = Date.now();
  /** Running cost of the current run, so the meter does not reset every turn. */
  let runCost = 0;
  let settings = loadFreeHandSettings();
  let enabled = settings.enabled;
  /** Tools withdrawn while the mode is on; overridable with `freehand.hideTools`. */
  let hideTools = new Set(settings.hideTools);

  // Tools cannot be unregistered, so the documented way to withdraw one is to
  // re-register it with `hidden` exposure; `direct` brings it back.
  function registerContextTool(exposure: "direct" | "hidden") {
    pi.registerTool({
      name: CONTEXT_TOOL,
      label: "Manage context",
      description:
        "Inspect, prune or compress this conversation's history. " +
        "action=list returns entry ids with role, estimated tokens and a preview; narrow it with sort=size, role, type, minTokens and limit. " +
        "action=edit takes entries [{id, replacement?}]: a null (or omitted) replacement removes that entry from future context, a string replaces its text. " +
        "action=summarize takes ids and replaces them with a compact head+tail digest in the first entry and removes the rest. " +
        "Shorten a tool result with a string replacement; remove an assistant message with tool calls only together with every matching tool result, all with null replacements. " +
        "Batches that break tool calls and results are rejected. " +
        "All edits apply from the next turn onward and are logged, so they can be undone.",
      exposure,
      parameters: Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("edit"), Type.Literal("summarize")]),
        entries: Type.Optional(
          Type.Array(
            Type.Object({
              id: Type.String(),
              replacement: Type.Optional(Type.String()),
            }),
          ),
        ),
        ids: Type.Optional(Type.Array(Type.String())),
        sort: Type.Optional(Type.Union([Type.Literal("chronological"), Type.Literal("size")])),
        role: Type.Optional(Type.String()),
        type: Type.Optional(Type.String()),
        minTokens: Type.Optional(Type.Number()),
        limit: Type.Optional(Type.Number()),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const sessionEntries = ctx.sessionManager.getBranch() as SessionEntryLike[];

        if (params.action === "list") {
          return {
            content: [
              {
                type: "text",
                text: listEntries(sessionEntries, {
                  sort: params.sort,
                  role: params.role,
                  type: params.type,
                  minTokens: params.minTokens,
                  limit: params.limit,
                }),
              },
            ],
            details: {},
          };
        }

        const ids = params.action === "summarize" ? params.ids ?? [] : params.entries?.map(e => e.id) ?? [];
        const wanted = new Set(ids);
        const targets = sessionEntries.filter((entry) => entry.id && wanted.has(entry.id));
        if (params.action === "summarize") {
          if (ids.length === 0) {
            return {
              content: [{ type: "text", text: "action=summarize needs ids; call action=list first." }],
              details: {},
            };
          }
          if (targets.length === 0) {
            return {
              content: [{ type: "text", text: `No entries matched: ${ids.join(", ")}` }],
              details: {},
            };
          }
          const digest = digestEntries(targets);
          const proposed: QueuedEdit[] = [{ targetId: targets[0].id!, replacement: digest }];
          for (const entry of targets.slice(1)) proposed.push({ targetId: entry.id!, replacement: null });
          const check = validateContextEdits(sessionEntries, [...edits, ...proposed]);
          if (!check.ok) {
            return { content: [{ type: "text", text: `No edits queued: ${check.error}` }], details: {} };
          }
          edits.push(...proposed);
          return {
            content: [
              {
                type: "text",
                text: `Queued a ${digest.length}-char digest of ${targets.length} entr${targets.length === 1 ? "y" : "ies"}; it applies from the next turn.`,
              },
            ],
            details: {},
          };
        }

        const count = params.entries?.length ?? 0;
        if (count === 0) {
          return {
            content: [{ type: "text", text: "action=edit needs entries; call action=list first to pick ids." }],
            details: {},
          };
        }
        const proposed: QueuedEdit[] = (params.entries ?? []).map(e => ({
          targetId: e.id,
          replacement: e.replacement ?? null,
        }));
        const check = validateContextEdits(sessionEntries, [...edits, ...proposed]);
        if (!check.ok) {
          return { content: [{ type: "text", text: `No edits queued: ${check.error}` }], details: {} };
        }
        edits.push(...proposed);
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

  let suspendedTools: string[] = [];
  function applyFreeHandTools() {
    const active = pi.getActiveTools();
    // Union, not replace: a second session_start must not forget the tools the
    // first one withdrew, or turning the mode off would not restore them.
    suspendedTools = [...new Set([...suspendedTools, ...active.filter((name) => hideTools.has(name))])];
    const kept = active.filter((name) => !hideTools.has(name));
    if (!kept.includes(CONTEXT_TOOL)) kept.push(CONTEXT_TOOL);
    pi.setActiveTools(kept);
  }

  /** Apply the mode in this session. Never writes settings. */
  function applyEnabled(next: boolean) {
    if (next === enabled) return;
    enabled = next;
    registerContextTool(enabled ? "direct" : "hidden");
    if (enabled) {
      applyFreeHandTools();
      startedAt = Date.now();
      return;
    }
    const kept = pi.getActiveTools().filter((name) => name !== CONTEXT_TOOL);
    pi.setActiveTools([...new Set([...kept, ...suspendedTools])]);
    suspendedTools = [];
    // Drop work queued under the old mode so it cannot resurface later.
    edits.length = 0;
  }

  /**
   * The toggle is applied even when persisting fails: the user's intent wins for
   * this session, but the failure is reported instead of looking like a save.
   */
  function setEnabled(next: boolean, ctx?: ExtensionContext) {
    settings = { ...settings, enabled: next };
    const saved = saveFreeHandSettings(settings, ctx?.cwd);
    applyEnabled(next);
    if (!saved.ok && ctx?.hasUI) {
      ctx.ui.notify(
        `FreeHand mode is ${next ? "on" : "off"} for this session, but the setting could not be saved: ${saved.error}`,
        "error",
      );
    }
  }

  registerContextTool(enabled ? "direct" : "hidden");

  function updateStatus(ctx: ExtensionContext) {
    if (ctx.hasUI) ctx.ui.setStatus("freehand", formatToggleStatus(ctx.ui.theme, "FreeHand", enabled));
  }

  let unwatchSettings: (() => void) | undefined;
  function stopWatching() {
    unwatchSettings?.();
    unwatchSettings = undefined;
  }

  pi.on("session_start", (_event, ctx) => {
    // Pending edits belong to the previous session or branch.
    edits.length = 0;
    // `.pi/settings.json` in the project can override the global toggle.
    settings = loadFreeHandSettings(ctx.cwd);
    hideTools = new Set(settings.hideTools);
    applyEnabled(settings.enabled);
    if (enabled) applyFreeHandTools();
    updateStatus(ctx);
    for (const warning of settingWarnings([SETTINGS_KEY])) {
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
    }
    // Another Pi window may toggle FreeHand while this one is open.
    stopWatching();
    unwatchSettings = watchSettings((change) => {
      if (!change.keys.includes(SETTINGS_KEY)) return;
      // Re-read through the project-aware loader so `hideTools` follows too.
      const next = loadFreeHandSettings(ctx.cwd);
      const hideToolsChanged = next.hideTools.join(",") !== settings.hideTools.join(",");
      settings = next;
      hideTools = new Set(settings.hideTools);
      applyEnabled(settings.enabled);
      if (enabled && hideToolsChanged) applyFreeHandTools();
      updateStatus(ctx);
    });
  });

  pi.on("session_tree", () => {
    edits.length = 0;
  });
  pi.on("session_shutdown", () => {
    stopWatching();
  });

  pi.registerCommand("freehand", {
    description: "Enable or disable FreeHand mode",
    getArgumentCompletions: (prefix) => {
      const matches = ["on", "off", "status", "edits", "undo"].filter((o) => o.startsWith(prefix));
      return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "" || arg === "toggle") {
        setEnabled(!enabled, ctx);
      } else if (arg === "on" || arg === "enable") {
        setEnabled(true, ctx);
      } else if (arg === "off" || arg === "disable") {
        setEnabled(false, ctx);
      } else if (arg === "edits") {
        const batches = readEditBatches(ctx.sessionManager.getBranch() as SessionEntryLike[]);
        ctx.ui.notify(formatEditBatches(batches), "info");
        return;
      } else if (arg === "undo") {
        const sessionEntries = ctx.sessionManager.getBranch() as SessionEntryLike[];
        const plan = planUndo(readEditBatches(sessionEntries), sessionEntries);
        if (plan.kind === "none") {
          ctx.ui.notify("Nothing to undo: no context edit is pending.", "info");
          return;
        }
        if (plan.kind === "empty") {
          ctx.ui.notify(
            `Batch #${plan.batch + 1} cannot be restored: its entries and their original text are gone from the session.`,
            "warning",
          );
          return;
        }
        const check = validateContextEdits(sessionEntries, [...edits, ...plan.edits]);
        if (!check.ok) {
          ctx.ui.notify(`Cannot restore batch #${plan.batch + 1}: ${check.error}`, "warning");
          return;
        }
        edits.push(...plan.edits);
        const skipped = plan.skipped > 0 ? ` (${plan.skipped} could not be restored)` : "";
        ctx.ui.notify(
          `Queued a restore of ${plan.edits.length} entr${plan.edits.length === 1 ? "y" : "ies"} from batch #${plan.batch + 1}${skipped}; it applies at the end of the next turn.`,
          "info",
        );
        return;
      } else if (arg !== "status") {
        ctx.ui.notify(`Unknown argument "${arg}". Use /freehand [on|off|status|edits|undo].`, "warning");
        return;
      }
      updateStatus(ctx);
      ctx.ui.notify(`FreeHand mode ${enabled ? "on" : "off"}.`, "info");
    },
  });

  // 1. Replace the whole system prompt with the minimal descriptive one, but
  //    carry skills and MCP servers across so the replacement does not remove
  //    the only description the model gets of them.
  pi.on("before_agent_start", (event, ctx) => {
    if (!enabled) return;
    event.systemPromptOptions.forceSystemPrompt = buildPrompt(pi, event.systemPromptOptions, ctx.isProjectTrusted());

    // Print mode requires the assistant to be the last message at the end of a run.
    // Materialize its saved meter before the next prompt (including after a resume).
    const pending = ctx.sessionManager.buildContextEntries().findLast((entry) =>
      ((entry.type === "custom" || entry.type === "custom_message") && entry.customType === METER_NOTE) ||
      (entry.type === "message" && entry.message.role !== "system"));
    if (pending?.type === "custom" && typeof pending.data === "string") {
      pi.sendMessage({ customType: METER_NOTE, content: pending.data, display: false }, { triggerTurn: false });
    }
  });

  // 2. At the end of each turn: apply queued context edits, then append the meter.
  pi.on("turn_end", (event, ctx) => {
    if (!enabled) return undefined;

    const entries = [...event.entries];
    const applied = edits.splice(0);
    for (const e of applied) {
      entries.push({
        type: "context_edit",
        targetId: e.targetId,
        // The API takes a content wrapper, not a bare string; null omits the entry.
        replacement: e.replacement === null ? null : { content: e.replacement },
      });
    }
    // Hidden audit trail so `/freehand edits` and `/freehand undo` can see it.
    // Undo restores are excluded here: they are marked with `undoOf` below, and
    // logging them would make the next undo a no-op.
    const logged = decorateEditsForLog(applied, ctx.sessionManager.getBranch() as SessionEntryLike[]);
    if (logged.length > 0) {
      try {
        pi.appendEntry(CONTEXT_EDIT_LOG, { edits: logged });
      } catch {
        // The prune already applies; a missing log entry must not break the turn.
      }
    }
    for (const edit of applied) {
      if (edit.undoOf === undefined) continue;
      try {
        pi.appendEntry(CONTEXT_EDIT_LOG, { undoOf: edit.undoOf });
      } catch {
        // Same rule: the restore applies even if the marker cannot be written.
      }
    }

    if (event.outcome !== "completed" || event.message.role !== "assistant") {
      return entries.length > event.entries.length ? { entries } : undefined;
    }
    const usage = event.message.usage;
    if (usage?.cost?.total != null) runCost += usage.cost.total;
    const contextUsage = ctx.getContextUsage();
    const meter = formatContextMeter({
      turnIndex: event.turnIndex + 1,
      tokens: contextUsage?.tokens ?? null,
      contextWindow: contextUsage?.contextWindow,
      inputTokens: usage?.input,
      cacheReadTokens: usage?.cacheRead,
      cacheWriteTokens: usage?.cacheWrite,
      outputTokens: usage?.output,
      turnCost: usage?.cost?.total,
      runCost,
      elapsedMs: Date.now() - startedAt,
    });

    // Keep each model-facing meter in the transcript, after any tool results.
    // A terminal print turn needs a state-only note until the next run starts.
    entries.push(ctx.mode === "print" && event.toolResults.length === 0
      ? { type: "custom", customType: METER_NOTE, data: meter }
      : { type: "custom_message", customType: METER_NOTE, content: meter, display: false });
    return { entries };
  });

  // Reset the clock when a run starts so elapsed time is per-run.
  pi.on("agent_start", () => {
    startedAt = Date.now();
    runCost = 0;
  });
}
