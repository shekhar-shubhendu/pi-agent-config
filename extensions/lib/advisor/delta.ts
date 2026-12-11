/**
 * advisor/delta — incremental primary transcript delta builder.
 *
 * Extracts only new messages since the advisor's last cursor, includes optional
 * assistant reasoning, bounds tool results by UTF-8 byte budget so the advisor
 * can inspect files directly with read/grep/find/ls, filters out prior advisor
 * messages, and splits oversized deltas (including single oversized entries)
 * into multiple discrete user messages for prompt cache stability.
 */

export const ADVISOR_NOTE_CUSTOM_TYPE = "advisor-note";
export const ADVISOR_TOOL_RESULT_MAX_BYTES = 4_096;
export const ADVISOR_DELTA_CHUNK_MAX_BYTES = 24_576;
export const ADVISOR_TOOL_ARG_MAX_BYTES = 1_536;

export interface SessionEntryLike {
  id: string;
  type: string;
  message?: {
    role: string;
    content?: unknown;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    customType?: string;
  };
  customType?: string;
  content?: unknown;
}

export interface DeltaBuildOptions {
  includeReasoning: boolean;
  cwd?: string;
  toolResultMaxBytes?: number;
  chunkMaxBytes?: number;
}

export interface DeltaBatch {
  /** One or more formatted user message payloads to feed the advisor. */
  messages: string[];
  /** New cursor entry id (unchanged if no new relevant entries). */
  nextCursorId: string | undefined;
  /** Number of primary entries represented in this delta. */
  entryCount: number;
}

function sliceUtf8ByBytes(text: string, maxBytes: number): { head: string; rest: string } {
  if (maxBytes <= 0) return { head: "", rest: text };
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { head: text, rest: "" };
  }
  let bytes = 0;
  let splitIndex = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    splitIndex += ch.length;
  }
  if (splitIndex === 0) {
    // Always advance by at least one code point to guarantee progress.
    const first = Array.from(text)[0] ?? "";
    splitIndex = first.length;
  }
  return {
    head: text.slice(0, splitIndex),
    rest: text.slice(splitIndex),
  };
}

function truncateUtf8(text: string, maxBytes: number, suffixHint?: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const totalBytes = Buffer.byteLength(normalized, "utf8");
  if (totalBytes <= maxBytes) return normalized;
  const { head } = sliceUtf8ByBytes(normalized, maxBytes);
  const omittedBytes = totalBytes - Buffer.byteLength(head, "utf8");
  const hint = suffixHint ? ` — ${suffixHint}` : "";
  return `${head}\n… [truncated ${omittedBytes} bytes${hint}]`;
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const obj = part as Record<string, unknown>;
    if (obj.type === "text" && typeof obj.text === "string") {
      parts.push(obj.text);
    }
  }
  return parts.join("\n");
}

function stripAdvisoryTags(text: string): string {
  return text.replace(/<advisory\b[^>]*>[\s\S]*?<\/advisory>/gi, "").trim();
}

function formatToolArgs(args: unknown): string {
  try {
    const raw = JSON.stringify(args ?? {});
    return truncateUtf8(raw, ADVISOR_TOOL_ARG_MAX_BYTES);
  } catch {
    return "(unserializable arguments)";
  }
}

function isAdvisorCustomEntry(entry: SessionEntryLike): boolean {
  if (entry.type === "custom_message" && entry.customType === ADVISOR_NOTE_CUSTOM_TYPE) {
    return true;
  }
  if (
    entry.type === "message" &&
    entry.message?.role === "custom" &&
    entry.message.customType === ADVISOR_NOTE_CUSTOM_TYPE
  ) {
    return true;
  }
  return false;
}

function formatEntryBlock(
  entry: SessionEntryLike,
  options: { includeReasoning: boolean; toolResultMaxBytes: number },
): string | undefined {
  if (isAdvisorCustomEntry(entry)) return undefined;

  if (entry.type === "custom_message") {
    const text = stripAdvisoryTags(extractTextContent(entry.content));
    if (!text) return undefined;
    const label = entry.customType ? `custom:${entry.customType}` : "custom";
    return `[${label}]\n${text}`;
  }

  if (entry.type !== "message" || !entry.message) return undefined;
  const msg = entry.message;

  if (msg.role === "user") {
    const text = stripAdvisoryTags(extractTextContent(msg.content));
    if (!text) return undefined;
    return `[user]\n${text}`;
  }

  if (msg.role === "assistant") {
    const lines: string[] = ["[assistant]"];
    const content = msg.content;
    if (typeof content === "string") {
      const cleaned = stripAdvisoryTags(content);
      if (cleaned) lines.push(cleaned);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const obj = part as Record<string, unknown>;
        if (obj.type === "thinking" && options.includeReasoning && typeof obj.thinking === "string") {
          const thought = obj.thinking.trim();
          if (thought) {
            lines.push("<thinking>");
            lines.push(truncateUtf8(thought, options.toolResultMaxBytes));
            lines.push("</thinking>");
          }
        } else if (obj.type === "text" && typeof obj.text === "string") {
          const cleaned = stripAdvisoryTags(obj.text);
          if (cleaned) lines.push(cleaned);
        } else if (obj.type === "toolCall" && typeof obj.name === "string") {
          const id = typeof obj.id === "string" ? ` id=${obj.id}` : "";
          lines.push(`[tool_call ${obj.name}${id}] ${formatToolArgs(obj.arguments)}`);
        }
      }
    }
    return lines.length > 1 ? lines.join("\n") : undefined;
  }

  if (msg.role === "toolResult") {
    const name = msg.toolName || "tool";
    const status = msg.isError ? "ERROR" : "ok";
    const id = msg.toolCallId ? ` id=${msg.toolCallId}` : "";
    const text = extractTextContent(msg.content);
    const body = text.trim()
      ? truncateUtf8(text, options.toolResultMaxBytes, "use read/grep to inspect full content")
      : "(empty)";
    return `[tool_result ${name}${id} ${status}]\n${body}`;
  }

  return undefined;
}

function splitOversizedBlock(block: string, maxBytes: number): string[] {
  if (Buffer.byteLength(block, "utf8") <= maxBytes) return [block];
  const pieces: string[] = [];
  let remaining = block;
  while (remaining.length > 0) {
    const { head, rest } = sliceUtf8ByBytes(remaining, maxBytes);
    pieces.push(head);
    remaining = rest;
  }
  return pieces;
}

/**
 * Split formatted blocks into discrete user messages bounded by UTF-8 byte
 * size, including splitting individual oversized entries.
 */
export function chunkDeltaBlocks(
  blocks: readonly string[],
  maxBytes = ADVISOR_DELTA_CHUNK_MAX_BYTES,
): string[] {
  if (blocks.length === 0) return [];
  const effectiveMax = Math.max(64, maxBytes);
  const normalizedBlocks = blocks.flatMap((block) => splitOversizedBlock(block, effectiveMax));

  const chunks: string[] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const block of normalizedBlocks) {
    const blockBytes = Buffer.byteLength(block, "utf8");
    const sepBytes = current.length > 0 ? 2 : 0;
    if (current.length > 0 && currentBytes + sepBytes + blockBytes > effectiveMax) {
      chunks.push(current.join("\n\n"));
      current = [block];
      currentBytes = blockBytes;
    } else {
      current.push(block);
      currentBytes += sepBytes + blockBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current.join("\n\n"));
  }
  return chunks;
}

/**
 * Build an incremental delta from `entries` starting strictly after `cursorId`.
 * If `cursorId` is not found (e.g. fresh session or branch rewrite), starts
 * from the beginning of `entries`.
 */
export function buildTranscriptDelta(
  entries: readonly SessionEntryLike[],
  cursorId: string | undefined,
  options: DeltaBuildOptions,
): DeltaBatch {
  if (entries.length === 0) {
    return { messages: [], nextCursorId: cursorId, entryCount: 0 };
  }

  let startIndex = 0;
  if (cursorId) {
    const found = entries.findIndex((entry) => entry.id === cursorId);
    if (found !== -1) {
      startIndex = found + 1;
    }
  }

  const slice = entries.slice(startIndex);
  if (slice.length === 0) {
    return { messages: [], nextCursorId: cursorId, entryCount: 0 };
  }

  const nextCursorId = slice[slice.length - 1]?.id ?? cursorId;
  const toolResultMaxBytes = options.toolResultMaxBytes ?? ADVISOR_TOOL_RESULT_MAX_BYTES;
  const chunkMaxBytes = options.chunkMaxBytes ?? ADVISOR_DELTA_CHUNK_MAX_BYTES;
  const escapedCwd = options.cwd
    ? options.cwd
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
    : undefined;
  const cwdAttr = escapedCwd ? ` cwd="${escapedCwd}"` : "";
  const envelopeBytes = Buffer.byteLength(
    `<transcript-delta${cwdAttr} part="999/999">\n\n</transcript-delta>`,
    "utf8",
  );
  const bodyMaxBytes = Math.max(64, chunkMaxBytes - envelopeBytes);

  const blocks: string[] = [];
  for (const entry of slice) {
    const formatted = formatEntryBlock(entry, {
      includeReasoning: options.includeReasoning,
      toolResultMaxBytes,
    });
    if (formatted) blocks.push(formatted);
  }

  if (blocks.length === 0) {
    return { messages: [], nextCursorId, entryCount: 0 };
  }

  const rawChunks = chunkDeltaBlocks(blocks, bodyMaxBytes);
  const messages = rawChunks.map((chunk, idx) => {
    const partAttr = rawChunks.length > 1 ? ` part="${idx + 1}/${rawChunks.length}"` : "";
    return `<transcript-delta${cwdAttr}${partAttr}>\n${chunk}\n</transcript-delta>`;
  });

  return {
    messages,
    nextCursorId,
    entryCount: blocks.length,
  };
}
