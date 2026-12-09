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
import { formatToggleStatus } from "./lib/status-ui.ts";
import {
  parseToggle,
  readToggle,
  registerSettingValidator,
  settingWarnings,
  toggleValidator,
  watchSettings,
  writeToggle,
  type SettingsResult,
} from "./lib/settings.ts";

// FreeHand's model-facing prompt lives beside this extension so it can be edited
// without touching the harness code. `/reload` picks up changes.
const PROMPT = readFileSync(new URL("./freehand-like.md", import.meta.url), "utf8").trim();

const CONTEXT_TOOL = "context";
const FILE_TOOLS = new Set(["read", "edit", "write"]);
const MCP_PREFIX = "mcp__";
const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const SETTINGS_KEY = "freehand";

type McpConfig = Record<string, unknown>;

/** Enabled unless the user turned it off; `freehand` stays a bare boolean. */
function loadPersistedState(): boolean {
  return readToggle(SETTINGS_KEY, true);
}

function savePersistedState(enabled: boolean): SettingsResult {
  return writeToggle(SETTINGS_KEY, enabled);
}

registerSettingValidator(SETTINGS_KEY, toggleValidator);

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
type ContextEdit = { targetId: string; replacement: string | null };

function preview(entry: unknown): string {
  const e = entry as Record<string, unknown>;
  // Pi wraps model messages in a session entry ({ type: "message", message });
  // custom entries keep their payload at the top level.
  const msg = (e?.message ?? e) as Record<string, unknown>;
  const role = String(msg?.role ?? e?.customType ?? e?.type ?? "?");
  let content = msg?.content ?? e?.content;
  if (content === undefined && typeof e?.summary === "string") content = e.summary;
  if (content === undefined && e?.data !== undefined) content = JSON.stringify(e.data);
  let text: string;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((p) => {
        const part = p as Record<string, unknown>;
        if (typeof part?.text === "string") return part.text;
        if (part?.type === "image") return "[image]";
        return JSON.stringify(p);
      })
      .join(" ");
  } else if (content !== undefined && content !== null) {
    text = JSON.stringify(content);
  } else {
    text = JSON.stringify(msg ?? {});
  }
  return `${role}\t${text.replace(/\s+/g, " ").slice(0, 140)}`;
}

export default function (pi: ExtensionAPI) {
  const edits: ContextEdit[] = [];
  let lastMeter: string | null = null;
  let startedAt = Date.now();
  let enabled = loadPersistedState();

  // Tools cannot be unregistered, so the documented way to withdraw one is to
  // re-register it with `hidden` exposure; `direct` brings it back.
  function registerContextTool(exposure: "direct" | "hidden") {
    pi.registerTool({
      name: CONTEXT_TOOL,
      label: "Manage context",
      description:
        "Inspect or prune this conversation's history. Use action=list to see entry ids and short previews. " +
        "Use action=edit with a list of {id, replacement?}: a null (or omitted) replacement removes that entry " +
        "from future context, a string replaces its text. Edits apply from the next turn onward.",
      exposure,
      parameters: Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("edit")]),
        entries: Type.Optional(
          Type.Array(
            Type.Object({
              id: Type.String(),
              replacement: Type.Optional(Type.String()),
            }),
          ),
        ),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        if (params.action === "list") {
          const lines = ctx.sessionManager.getEntries().map((e) => {
            const id = (e as { id?: string }).id ?? "?";
            return `${id}\t${preview(e)}`;
          });
          return {
            content: [{ type: "text", text: lines.join("\n") || "(no entries)" }],
            details: {},
          };
        }
        const count = params.entries?.length ?? 0;
        for (const e of params.entries ?? []) {
          edits.push({ targetId: e.id, replacement: e.replacement ?? null });
        }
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
    suspendedTools = active.filter((name) => FILE_TOOLS.has(name));
    const kept = active.filter((name) => !FILE_TOOLS.has(name));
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
    lastMeter = null;
  }

  /**
   * The toggle is applied even when persisting fails: the user's intent wins for
   * this session, but the failure is reported instead of looking like a save.
   */
  function setEnabled(next: boolean, ctx?: ExtensionContext) {
    const saved = savePersistedState(next);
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
    if (enabled) applyFreeHandTools();
    updateStatus(ctx);
    for (const warning of settingWarnings([SETTINGS_KEY])) {
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
    }
    // Another Pi window may toggle FreeHand while this one is open.
    stopWatching();
    unwatchSettings = watchSettings(({ keys, settings }) => {
      if (!keys.includes(SETTINGS_KEY)) return;
      applyEnabled(parseToggle(settings[SETTINGS_KEY], true));
      updateStatus(ctx);
    });
  });

  pi.on("session_shutdown", () => {
    stopWatching();
  });

  pi.registerCommand("freehand", {
    description: "Enable or disable FreeHand mode",
    getArgumentCompletions: (prefix) => {
      const matches = ["on", "off", "status"].filter((o) => o.startsWith(prefix));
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
      } else if (arg !== "status") {
        ctx.ui.notify(`Unknown argument "${arg}". Use /freehand [on|off|status].`, "warning");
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
  });

  // 2. At the end of each turn: apply queued context edits, then remember the meter.
  pi.on("turn_end", (event, ctx) => {
    if (!enabled) return undefined;

    const entries = [...event.entries];
    for (const e of edits.splice(0)) {
      entries.push({
        type: "context_edit",
        targetId: e.targetId,
        // The API takes a content wrapper, not a bare string; null omits the entry.
        replacement: e.replacement === null ? null : { content: e.replacement },
      });
    }

    const usage = (event.message as {
      usage?: { input?: number; output?: number; cost?: { total?: number } };
    })?.usage;
    const contextTokens = ctx.getContextUsage()?.tokens;
    const elapsedMin = (Date.now() - startedAt) / 60000;
    lastMeter =
      `[harness] turn ${event.turnIndex + 1} | context ${contextTokens ?? "?"} tokens` +
      (usage?.input != null ? ` | in ${usage.input} out ${usage.output ?? "?"}` : "") +
      (usage?.cost?.total != null ? ` | $${usage.cost.total.toFixed(2)}` : "") +
      ` | ${elapsedMin.toFixed(1)} min elapsed`;

    // Only return a proposal when context edits were added; the meter is
    // delivered through the `context` event below, not as a session entry.
    return entries.length > event.entries.length ? { entries } : undefined;
  });

  // 3. The meter enters the model's context as a note on the next request. This is
  //    done through the `context` event (request-only, not persisted) so the stored
  //    session still ends on the assistant's reply and print mode keeps working.
  pi.on("context", (event) => {
    if (!enabled || !lastMeter) return undefined;
    const meter = lastMeter;
    lastMeter = null;
    return {
      messages: [
        ...event.messages,
        { role: "user", content: [{ type: "text", text: meter }], timestamp: Date.now() },
      ],
    };
  });

  // Reset the clock when a run starts so elapsed time is per-run.
  pi.on("agent_start", () => {
    startedAt = Date.now();
  });
}
