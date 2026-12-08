/**
 * gitleaks-guard
 *
 * Scans outgoing conversation content with the gitleaks CLI before it reaches
 * an LLM provider:
 *   - user prompts          -> `input` event
 *   - tool results          -> `tool_result` event
 *   - assistant messages    -> `message_end` event
 *   - tool calls            -> `tool_call` event
 *   - outgoing context      -> `context_with_system` event
 *   - provider requests     -> `before_provider_request` event
 *   - agent start           -> `before_agent_start` event
 *   - compaction summaries  -> `session_before_compact` / `session_compact` events
 *
 * If gitleaks reports secrets, the content is blocked/replaced and the user is
 * notified. User prompts are handled without an LLM call; tool results and
 * assistant messages are replaced with a safe warning so the secret is not
 * included in future context.
 *
 * Toggle the guard at runtime with:
 *   /gitleaks on|off|status
 *
 * The toggle is persisted across sessions in `~/.pi/agent/settings.json`
 * (defaults to enabled).
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatToggleStatus } from "./lib/status-ui.ts";

const GITLEAKS = process.env.GITLEAKS_PATH?.trim() || "gitleaks";
const SCAN_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1_000_000;
const SETTINGS_FILE = "settings.json";

function settingsPath(): string {
  return join(getAgentDir(), SETTINGS_FILE);
}

function loadPersistedState(): boolean {
  try {
    const data = JSON.parse(readFileSync(settingsPath(), "utf8")) as Record<string, unknown>;
    if (typeof data.gitleaks === "boolean") return data.gitleaks;
    if (data.gitleaks && typeof data.gitleaks === "object" && typeof (data.gitleaks as { enabled?: unknown }).enabled === "boolean") {
      return (data.gitleaks as { enabled: boolean }).enabled;
    }
  } catch {
    // Ignore read or parse errors
  }
  return true;
}

function savePersistedState(enabled: boolean): void {
  const path = settingsPath();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    data = {};
  }
  data.gitleaks = enabled;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  } catch {
    // Ignore write failures
  }
}

type GitleaksFinding = {
  RuleID?: string;
  Description?: string;
  StartLine?: number;
  EndLine?: number;
  StartColumn?: number;
  EndColumn?: number;
  File?: string;
  [key: string]: unknown;
};

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, type);
    return;
  }
  process.stderr.write(`[gitleaks-guard] ${message}\n`);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const p = part as Record<string, unknown>;
      if (typeof p.text === "string") return p.text;
      if (p.type === "toolCall") {
        const args = typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments ?? {});
        return `${String(p.name ?? "tool")} ${args}`;
      }
      return "";
    })
    .join("\n");
}

function extractTextFromMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const msg = message as Record<string, unknown>;
  const parts = [extractTextFromContent(msg.content)];

  if (typeof msg.output === "string") parts.push(msg.output);
  if (typeof msg.command === "string") parts.push(msg.command);
  if (typeof msg.summary === "string") parts.push(msg.summary);
  if (msg.sections && typeof msg.sections === "object") {
    for (const value of Object.values(msg.sections as Record<string, unknown>)) {
      if (typeof value === "string") parts.push(value);
    }
  }

  const text = parts.filter(Boolean).join("\n");
  return text.trim() ? text : JSON.stringify(msg);
}

function extractTextFromMessages(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  return messages
    .map((message) => extractTextFromMessage(message))
    .filter(Boolean)
    .join("\n");
}

/**
 * Run gitleaks against `text` through stdin.
 *
 * Returns the parsed JSON findings array. Rejects if gitleaks exits non-zero,
 * produces malformed JSON, times out, or cannot be spawned.
 */
function runGitleaks(text: string, signal?: AbortSignal): Promise<GitleaksFinding[]> {
  return new Promise((resolve, reject) => {
    const configPath = process.env.GITLEAKS_CONFIG?.trim();
    const args = [
      "detect",
      "--pipe",
      "--no-banner",
      ...(configPath ? ["--config", configPath] : []),
      "--report-format",
      "json",
      "--report-path",
      "-",
      "--exit-code",
      "0",
      "--log-level",
      "error",
    ];

    const child = spawn(GITLEAKS, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });

    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      child.kill("SIGTERM");
      const force = setTimeout(() => {
        if (!settled && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 2_000);
      force.unref?.();
      reject(new Error(`gitleaks scan timed out after ${SCAN_TIMEOUT_MS}ms`));
    }, SCAN_TIMEOUT_MS);
    timer.unref?.();

    const onAbort = () => {
      if (!settled) child.kill("SIGTERM");
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = (findings: GitleaksFinding[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(findings);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      if (outputBytes + Buffer.byteLength(chunk) > MAX_OUTPUT_BYTES) {
        fail(new Error("gitleaks output exceeded 1 MB"));
        child.kill("SIGTERM");
        return;
      }
      outputBytes += Buffer.byteLength(chunk);
      stdout += chunk;
    });

    child.stderr.on("data", (chunk: string) => {
      if (outputBytes + Buffer.byteLength(chunk) > MAX_OUTPUT_BYTES) {
        stderr += chunk.slice(0, Math.max(0, MAX_OUTPUT_BYTES - outputBytes));
        outputBytes = MAX_OUTPUT_BYTES;
        return;
      }
      outputBytes += Buffer.byteLength(chunk);
      stderr += chunk;
    });

    child.on("error", (error) => {
      fail(new Error(`failed to start gitleaks: ${error.message}`));
    });

    child.on("close", (code, signalCode) => {
      if (settled) return;

      if (signalCode) {
        fail(new Error(`gitleaks was terminated (${signalCode})`));
        return;
      }

      if (code !== 0) {
        const detail = stderr.trim() || `exit code ${code}`;
        fail(new Error(`gitleaks failed: ${detail}`));
        return;
      }

      const raw = stdout.trim();
      if (!raw) {
        succeed([]);
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        fail(new Error("gitleaks returned non-JSON output"));
        return;
      }

      if (!Array.isArray(parsed)) {
        fail(new Error("gitleaks returned an unexpected JSON shape"));
        return;
      }

      succeed(parsed as GitleaksFinding[]);
    });

    child.stdin.on("error", (error) => {
      // EPIPE while gitleaks is shutting down is not a scan failure; close handles it.
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") {
        fail(new Error(`failed to write prompt to gitleaks: ${error.message}`));
      }
    });

    child.stdin.end(text);
  });
}

function describeFinding(finding: GitleaksFinding, index: number): string {
  const rule = finding.RuleID ?? `finding-${index + 1}`;
  const line = finding.StartLine != null ? `line ${finding.StartLine}` : null;
  const column = finding.StartColumn != null ? `column ${finding.StartColumn}` : null;
  const location = [line, column].filter(Boolean).join(", ");
  const detail = finding.Description ? ` (${finding.Description})` : "";
  return location ? `${rule}${detail} at ${location}` : `${rule}${detail}`;
}

function summarizeFindings(findings: GitleaksFinding[]): string {
  const preview = findings.slice(0, 5).map(describeFinding).join("; ");
  const more = findings.length > 5 ? ` and ${findings.length - 5} more` : "";
  return `gitleaks found ${findings.length} potential secret${findings.length === 1 ? "" : "s"}${more}. ${preview}.`;
}

type BlockedSource =
  | "tool result"
  | "assistant message"
  | "outgoing context"
  | "tool call"
  | "provider request"
  | "agent start"
  | "compaction";

function blockedText(source: BlockedSource): string {
  return `[gitleaks-guard] This ${source} was blocked because it contained secrets.`;
}

function blockedMessage(source: BlockedSource) {
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text: blockedText(source) }],
    timestamp: Date.now(),
  };
}

function safeProviderPayload(source: BlockedSource) {
  return {
    messages: [{ role: "user", content: [{ type: "text", text: blockedText(source) }] }],
  };
}

function extractTextFromValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const contentText = extractTextFromContent(value);
    if (contentText.trim()) return contentText;
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  if (value && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return value === undefined ? "" : String(value);
}

function extractTextFromToolResult(event: unknown): string {
  if (!event || typeof event !== "object") return "";
  const result = event as Record<string, unknown>;
  return [
    extractTextFromContent(result.content),
    extractTextFromValue(result.details),
    extractTextFromValue(result.structuredContent),
  ].filter(Boolean).join("\n");
}

export default function (pi: ExtensionAPI) {
  let enabled = loadPersistedState();

  function setEnabled(next: boolean) {
    enabled = next;
    savePersistedState(enabled);
  }

  function updateStatus(ctx: ExtensionContext) {
    if (ctx.hasUI) ctx.ui.setStatus("gitleaks", formatToggleStatus(ctx.ui.theme, "Gitleaks", enabled));
  }
  pi.on("session_start", (_event, ctx) => updateStatus(ctx));

  pi.registerCommand("gitleaks", {
    description: "Enable or disable gitleaks prompt scanning",
    getArgumentCompletions: (prefix) => {
      const matches = ["on", "off", "status"].filter((option) => option.startsWith(prefix));
      return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "" || arg === "toggle") {
        setEnabled(!enabled);
      } else if (arg === "on" || arg === "enable") {
        setEnabled(true);
      } else if (arg === "off" || arg === "disable") {
        setEnabled(false);
      } else if (arg !== "status") {
        notify(ctx, `Unknown argument "${arg}". Use /gitleaks [on|off|status].`, "warning");
        return;
      }
      updateStatus(ctx);
      notify(ctx, `Gitleaks prompt guard ${enabled ? "on" : "off"}.`, "info");
    },
  });

  // 1. User prompts: block them before the first LLM call.
  pi.on("input", async (event, ctx) => {
    if (!enabled || event.source === "extension") {
      return { action: "continue" };
    }

    const prompt = event.text;
    if (!prompt.trim()) {
      return { action: "continue" };
    }

    let findings: GitleaksFinding[];
    try {
      findings = await runGitleaks(prompt, ctx.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `Blocked prompt because the gitleaks scan could not be completed: ${message}`, "error");
      return { action: "handled" };
    }

    if (findings.length === 0) {
      return { action: "continue" };
    }

    notify(ctx, `Blocked prompt: ${summarizeFindings(findings)}`, "warning");
    return { action: "handled" };
  });

  // 2. Tool results: replace secrets read from files, env, command output, etc.
  pi.on("tool_result", async (event, ctx) => {
    if (!enabled) return undefined;

    const text = extractTextFromToolResult(event);
    if (!text.trim()) return undefined;

    let findings: GitleaksFinding[];
    try {
      findings = await runGitleaks(text, ctx.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `Blocked tool result because the gitleaks scan could not be completed: ${message}`, "error");
      return {
        content: [{ type: "text", text: blockedText("tool result") }],
        details: undefined,
        structuredContent: undefined,
      };
    }

    if (findings.length === 0) return undefined;

    notify(ctx, `Blocked tool result: ${summarizeFindings(findings)}`, "warning");
    return {
      content: [{ type: "text", text: blockedText("tool result") }],
      details: undefined,
      structuredContent: undefined,
    };
  });

  // 3. Assistant messages: replace model-generated messages that contain secrets
  //    so they cannot be sent back to the provider in later turns.
  pi.on("message_end", async (event, ctx) => {
    if (!enabled) return undefined;

    const text = extractTextFromMessage(event.message);
    if (!text.trim()) return undefined;

    let findings: GitleaksFinding[];
    try {
      findings = await runGitleaks(text, ctx.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `Blocked assistant message because the gitleaks scan could not be completed: ${message}`, "error");
      const original = event.message as Record<string, unknown>;
      return {
        message: {
          ...original,
          content: [{ type: "text", text: blockedText("assistant message") }],
        },
      };
    }

    if (findings.length === 0) return undefined;

    notify(ctx, `Blocked assistant message: ${summarizeFindings(findings)}`, "warning");
    const original = event.message as Record<string, unknown>;
    return {
      message: {
        ...original,
        content: [{ type: "text", text: blockedText("assistant message") }],
      },
    };
  });

  // 4. Outgoing context: final gate before each provider request. Extensions such
  //    as context-mode can inject stored or indexed content into the system prompt
  //    or transcript without going through the per-message scans above, so scan the
  //    assembled full transcript (system messages included) and replace it if any
  //    secret is present.
  pi.on("context_with_system", async (event, ctx) => {
    if (!enabled) return undefined;

    const text = extractTextFromMessages(event.messages);
    if (!text.trim()) return undefined;

    let findings: GitleaksFinding[];
    try {
      findings = await runGitleaks(text, ctx.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `Blocked outgoing context because the gitleaks scan could not be completed: ${message}`, "error");
      return {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: blockedText("outgoing context") }],
            timestamp: Date.now(),
          },
        ],
      };
    }

    if (findings.length === 0) return undefined;

    notify(ctx, `Blocked outgoing context: ${summarizeFindings(findings)}`, "warning");
    return {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: blockedText("outgoing context") }],
          timestamp: Date.now(),
        },
      ],
    };
  });

  // 5. Tool calls: block execution before a secret in tool arguments reaches a
  //    shell, MCP server, or persistent log.
  pi.on("tool_call", async (event, ctx) => {
    if (!enabled) return undefined;

    const text = extractTextFromValue(event.input);
    if (!text.trim()) return undefined;

    let findings: GitleaksFinding[];
    try {
      findings = await runGitleaks(text, ctx.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `Blocked tool call because the gitleaks scan could not be completed: ${message}`, "error");
      return { block: true, reason: `gitleaks scan failed: ${message}`, terminate: true };
    }

    if (findings.length === 0) return undefined;

    notify(ctx, `Blocked tool call: ${summarizeFindings(findings)}`, "warning");
    return { block: true, reason: summarizeFindings(findings), terminate: true };
  });

  // 6. Agent start: context-mode can inject stored/indexed content into the
  //    system prompt before the turn begins. Scan that path early and replace the
  //    system prompt if it contains secrets.
  pi.on("before_agent_start", async (event, ctx) => {
    if (!enabled) return undefined;

    const prompt = (event as unknown as Record<string, unknown>).prompt;
    const parts = [event.systemPrompt];
    if (typeof prompt === "string") parts.push(prompt);
    const text = parts.filter(Boolean).join("\n");
    if (!text.trim()) return undefined;

    let findings: GitleaksFinding[];
    try {
      findings = await runGitleaks(text, ctx.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `Blocked agent start because the gitleaks scan could not be completed: ${message}`, "error");
      return { systemPrompt: blockedText("agent start") };
    }

    if (findings.length === 0) return undefined;

    notify(ctx, `Blocked agent start: ${summarizeFindings(findings)}`, "warning");
    return { systemPrompt: blockedText("agent start") };
  });

  // 7. Provider request: final egress gate after Pi has assembled the actual
  //    provider payload.
  pi.on("before_provider_request", async (event, ctx) => {
    if (!enabled) return undefined;

    const text = extractTextFromValue(event.payload);
    if (!text.trim()) return undefined;

    let findings: GitleaksFinding[];
    try {
      findings = await runGitleaks(text, ctx.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `Blocked provider request because the gitleaks scan could not be completed: ${message}`, "error");
      return safeProviderPayload("provider request");
    }

    if (findings.length === 0) return undefined;

    notify(ctx, `Blocked provider request: ${summarizeFindings(findings)}`, "warning");
    return safeProviderPayload("provider request");
  });

  // 8. Before compaction: cancel summarization if the entries being compacted
  //    contain secrets, so they are not folded into a long-lived summary.
  pi.on("session_before_compact", async (event, ctx) => {
    if (!enabled) return undefined;

    const text = extractTextFromValue(event.branchEntries);
    if (!text.trim()) return undefined;

    let findings: GitleaksFinding[];
    try {
      findings = await runGitleaks(text, ctx.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `Blocked compaction because the gitleaks scan could not be completed: ${message}`, "error");
      return { cancel: true };
    }

    if (findings.length === 0) return undefined;

    notify(ctx, `Blocked compaction: ${summarizeFindings(findings)}`, "warning");
    return { cancel: true };
  });

  // 9. After compaction: backstop warning if a summary still contains a secret.
  pi.on("session_compact", async (event, ctx) => {
    if (!enabled) return undefined;

    const text = extractTextFromValue(event.compactionEntry);
    if (!text.trim()) return undefined;

    let findings: GitleaksFinding[];
    try {
      findings = await runGitleaks(text, ctx.signal);
    } catch {
      return undefined;
    }

    if (findings.length === 0) return undefined;

    notify(ctx, `Compaction summary still contains: ${summarizeFindings(findings)}`, "warning");
  });

}
