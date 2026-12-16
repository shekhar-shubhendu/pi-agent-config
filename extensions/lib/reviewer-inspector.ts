import { getMarkdownTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  ScrollView,
  matchesKey,
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  formatInspectorToolCall,
  formatInspectorToolResult,
  formatReviewModelDisplay,
  isInspectorToggleKey,
  shortModelLabel,
  type ReviewMessage,
  type ReviewStatus,
} from "./reviewer.ts";

export interface ReviewInspectorEntry {
  targetSummary: string;
  requestedModel?: string;
  resolvedModel?: string;
  isRouterModel?: boolean;
  messages?: readonly ReviewMessage[];
  partialMessage?: ReviewMessage;
  status?: ReviewStatus;
  errorMessage?: string;
}

interface ReviewInspectorOptions {
  tui: Pick<TUI, "requestRender"> & { terminal: Pick<TUI["terminal"], "rows"> };
  theme: Theme;
  keybindings: Pick<KeybindingsManager, "matches">;
  getEntry: () => ReviewInspectorEntry;
  close: () => void;
  cancel: () => void;
}

const isActive = (entry: ReviewInspectorEntry) =>
  entry.status === undefined || entry.status === "pending" || entry.status === "running";
const oneLine = (text: string) => replaceControlCharacters(stripTerminalSequences(text));
const cleanMarkdown = (text: string) => stripTerminalSequences(text)
  .replace(/\r\n/g, "\n")
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ");

export function createReviewInspector(options: ReviewInspectorOptions): Component {
  const { tui, theme, keybindings } = options;
  const requestRender = () => tui.requestRender();
  const markdownTheme = getMarkdownTheme();
  const assistantBlocks = new WeakMap<ReviewMessage, Markdown[]>();
  let layout: { width: number; lines: readonly string[]; starts: number[] } | undefined;
  let dirty = true;

  function renderTranscript(width: number) {
    const entry = options.getEntry();
    const messages = entry.messages ?? [];
    const lines: string[] = [];
    const starts: number[] = [];
    const padding = width >= 10 ? "  " : "";
    const innerWidth = width - padding.length * 2;
    const results = new Map<string, ReviewMessage>();
    const calls = new Set<string>();
    for (const msg of messages) {
      if (msg.role === "toolResult" && msg.toolCallId) results.set(msg.toolCallId, msg);
      if (msg.role === "assistant") {
        for (const part of msg.content) {
          if (part.type === "toolCall" && part.id) calls.add(part.id);
        }
      }
    }

    function append(block: readonly string[]) {
      if (block.length === 0) return;
      if (lines.length > 0) lines.push("");
      starts.push(lines.length);
      for (const line of block) lines.push(padding + line);
    }

    function toolRow(title: string, result?: ReviewMessage) {
      const summary = result ? oneLine(formatInspectorToolResult(result.content, result.isError))
        : isActive(entry) ? "Running…" : "No result";
      const titleWidth = innerWidth >= 28 ? Math.max(12, Math.floor(innerWidth * 0.6)) : innerWidth;
      const label = theme.fg("toolTitle", theme.bold(truncateToWidth(oneLine(title), titleWidth)));
      const content = innerWidth >= 28
        ? `${label}${theme.fg(result?.isError ? "error" : "toolOutput", `  ${summary}`)}`
        : label;
      const bg = result ? result.isError ? "toolErrorBg" : "toolSuccessBg" : "toolPendingBg";
      append([theme.bg(bg, truncateToWidth(content, innerWidth, "…", true))]);
    }

    for (const msg of entry.partialMessage ? [...messages, entry.partialMessage] : messages) {
      if (msg.role === "assistant") {
        let blocks = assistantBlocks.get(msg);
        if (!blocks) {
          blocks = msg.content.flatMap((part) => part.type === "text" && part.text?.trim()
            ? [new Markdown(cleanMarkdown(part.text), 0, 0, markdownTheme)] : []);
          assistantBlocks.set(msg, blocks);
        }
        let textIndex = 0;
        for (const part of msg.content) {
          if (part.type === "text" && part.text?.trim()) append(blocks[textIndex++].render(innerWidth));
          if (part.type === "toolCall") {
            toolRow(formatInspectorToolCall(part.name || "tool", part.arguments), part.id ? results.get(part.id) : undefined);
          }
        }
      } else if (msg.role === "toolResult" && (!msg.toolCallId || !calls.has(msg.toolCallId))) {
        toolRow(msg.toolName ?? "Tool result", msg);
      }
    }
    if (entry.errorMessage && (entry.status === "failed" || entry.status === "aborted")) {
      const markdown = new Markdown(cleanMarkdown(entry.errorMessage), 0, 0, markdownTheme, {
        color: (text) => theme.fg("error", text),
      });
      append(markdown.render(innerWidth));
    }
    if (!lines.length && isActive(entry)) append([theme.fg("muted", "Waiting for reviewer output…")]);
    return { width, lines, starts };
  }

  const viewport = new ScrollView({
    render: (width) => (layout = renderTranscript(width)).lines,
    invalidate() {},
  }, { follow: "end", scrollbar: "hidden" });

  return {
    render(width) {
      const height = Math.max(1, tui.terminal.rows || 24);
      if (width < 1) return [];
      const bodyHeight = Math.max(1, height - 2);
      const oldLayout = layout;
      const top = viewport.scrollTop;
      const anchor = oldLayout && oldLayout.width !== width && !viewport.isFollowingEnd
        ? oldLayout.starts.findLastIndex((start) => start <= top)
        : -1;
      const lines = dirty || !layout || layout.width !== width ? viewport.render(width) : layout.lines;
      dirty = false;
      viewport.updateLayout(lines.length, bodyHeight, requestRender);
      if (anchor >= 0 && layout && oldLayout && lines.length > bodyHeight) {
        const start = layout.starts[anchor];
        if (start !== undefined) {
          const last = (layout.starts[anchor + 1] ?? lines.length) - 1;
          viewport.scrollTo(Math.min(last, start + top - oldLayout.starts[anchor]), { disableFollow: true });
        }
      } else if (lines.length <= bodyHeight) {
        viewport.scrollToEnd();
      }

      const entry = options.getEntry();
      const model = formatReviewModelDisplay(entry.requestedModel, entry.resolvedModel, entry.isRouterModel);
      const label = `${theme.fg("accent", theme.bold("Reviewer"))}${theme.fg("dim", " · ")}${theme.fg("text", oneLine(entry.targetSummary))}`;
      const modelWidth = Math.floor(width * 0.45);
      const modelText = visibleWidth(oneLine(model)) > modelWidth && entry.resolvedModel
        ? shortModelLabel(entry.resolvedModel) : model;
      const modelLabel = width >= 32 && model ? truncateToWidth(oneLine(modelText), modelWidth) : "";
      const title = modelLabel
        ? `${truncateToWidth(label, width - visibleWidth(modelLabel) - 3, "…", true)}  ${theme.fg("muted", modelLabel)}`
        : label;
      const status = entry.status === "completed" ? theme.fg("success", "Completed")
        : entry.status === "failed" ? theme.fg("error", "Failed")
        : entry.status === "aborted" ? theme.fg("warning", "Cancelled")
        : viewport.isFollowingEnd ? theme.fg("muted", "Following") : theme.fg("warning", "Paused");
      const resume = isActive(entry) && !viewport.isFollowingEnd ? " · G/End follow" : "";
      const cancel = isActive(entry) ? " · c cancel reviews" : "";
      const footer = `${status}${theme.fg("dim", `${resume} · Esc close${cancel}`)}`;
      const body = Array.from({ length: bodyHeight }, (_, i) => lines[viewport.scrollTop + i] ?? "");
      return [...(height > 2 ? [` ${title}`] : []), ...body, ...(height > 1 ? [` ${footer}`] : [])]
        .map((line) => truncateToWidth(line, width, "…", true));
    },
    handleInput(data) {
      if (data === "q" || data === "Q" || isInspectorToggleKey(data) || matchesKey(data, "escape") || keybindings.matches(data, "tui.select.cancel")) {
        options.close();
      } else if (data === "c" || data === "C") {
        if (isActive(options.getEntry())) options.cancel();
      } else if (data === "g" || matchesKey(data, "home")) {
        viewport.scrollToStart();
      } else if (data === "G" || matchesKey(data, "end")) {
        viewport.scrollToEnd();
      } else if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+b")) {
        viewport.scrollBy(-Math.max(1, viewport.viewportHeight));
      } else if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+f")) {
        viewport.scrollBy(Math.max(1, viewport.viewportHeight));
      } else if (data === "k" || matchesKey(data, "up") || keybindings.matches(data, "tui.select.up")) {
        viewport.scrollBy(-1);
      } else if (data === "j" || matchesKey(data, "down") || keybindings.matches(data, "tui.select.down")) {
        viewport.scrollBy(1);
      }
    },
    invalidate() { dirty = true; },
  };
}
