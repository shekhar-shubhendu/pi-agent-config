import assert from "node:assert/strict";
import { initTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createReviewInspector, type ReviewInspectorEntry } from "../../extensions/lib/reviewer-inspector.ts";
import type { ReviewMessage } from "../../extensions/lib/reviewer.ts";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    initTheme("dark");
    const tui = { terminal: { rows: 10 }, requestRender() {} };
    const messages: ReviewMessage[] = [
      { role: "user" as const, content: [{ type: "text", text: "private bootstrap prompt" }] },
      { role: "assistant" as const, content: [{ type: "text", text: Array.from({ length: 30 }, (_, i) => `line-${i}`).join("\n\n") }] },
    ];
    const entry: ReviewInspectorEntry = { targetSummary: "working tree", status: "running", messages };
    let closes = 0;
    let cancels = 0;
    const open = () => createReviewInspector({
      tui,
      theme: ctx.ui.theme,
      keybindings: { matches: () => false },
      getEntry: () => entry,
      close: () => { closes++; },
      cancel: () => { cancels++; },
    });
    const inspector = open();
    const frame = (width = 64) => inspector.render(width).map(stripTerminalSequences).join("\n");
    assert.match(frame(), /line-29/);
    assert.doesNotMatch(frame(), /line-0\b/);
    assert.match(frame(), /Following/);

    inspector.handleInput?.("\x1b[H");
    const paused = frame();
    assert.match(paused, /line-0\b/);
    assert.match(paused, /Paused/);
    assert.doesNotMatch(paused, /private bootstrap prompt/);
    messages.push({ role: "assistant", content: [{ type: "text", text: "new tail" }] });
    inspector.invalidate();
    assert.equal(frame(), paused);
    inspector.handleInput?.("G");
    assert.match(frame(), /new tail/);
    assert.match(frame(), /Following/);

    inspector.handleInput?.("\x1b[A");
    assert.match(frame(), /Paused/);
    inspector.handleInput?.("\x1b[B");
    assert.match(frame(), /Following/);
    inspector.handleInput?.("q");
    assert.equal(closes, 1);
    assert.match(open().render(64).map(stripTerminalSequences).join("\n"), /new tail/);

    inspector.handleInput?.("g");
    const pausedWhileStreaming = frame();
    entry.partialMessage = { role: "assistant", content: [{ type: "text", text: "**Live finding**" }] };
    inspector.invalidate();
    assert.equal(frame(), pausedWhileStreaming);
    inspector.handleInput?.("\x1b[F");
    assert.match(frame(), /Live finding/);
    assert.doesNotMatch(frame(), /\*\*Live/);
    messages.push(entry.partialMessage);
    entry.partialMessage = undefined;
    inspector.invalidate();
    assert.equal(frame().match(/Live finding/g)?.length, 1);

    inspector.handleInput?.("c");
    assert.equal(cancels, 1);
    tui.terminal.rows = 100;
    messages.push({ role: "assistant", content: [
      { type: "thinking", text: "private reasoning" },
      { type: "toolCall", id: "read_1", name: "read", arguments: { path: "test.ts" } },
      { type: "toolCall", id: "grep_1", name: "grep", arguments: { pattern: "search" } },
    ] });
    messages.push({ role: "toolResult", toolCallId: "read_1", isError: true, content: [
      { type: "text", text: "Permission denied" },
    ] });
    messages.push({ role: "toolResult", content: [{ type: "text", text: "Result without call id" }] });
    messages.push({ role: "assistant", content: [
      { type: "text", text: "**Final finding**\n\n```ts\nconst answer = 42;\n```\n\n\x1b]52;c;secret\x07\x1b[2Jsafe text" },
    ] });
    inspector.invalidate();
    const transcript = frame();
    assert.match(transcript, /read test\.ts +✖ Permission denied/);
    assert.match(transcript, /grep \/search\/ +Running/);
    assert.match(transcript, /Tool result +✔ Result without call id/);
    assert.match(transcript, /Final finding/);
    assert.match(transcript, /const answer = 42;/);
    assert.match(transcript, /safe text/);
    assert.doesNotMatch(transcript, /\*\*Final finding|private reasoning|secret/);
    assert.equal(transcript.match(/Final finding/g)?.length, 1);
    inspector.handleInput?.("k");
    assert.match(frame(), /Following/);
    inspector.handleInput?.("\x1b[F");
    assert.match(frame(), /Following/);

    entry.targetSummary = "a very long review target ".repeat(4);
    entry.requestedModel = "router/auto";
    entry.resolvedModel = "mock/fixture-model";
    entry.status = "failed";
    entry.errorMessage = "Could not finish the review";
    inspector.invalidate();
    assert.match(frame(), /Reviewer.*fixture-model/);
    assert.match(frame(), /Failed/);
    assert.match(frame(), /Could not finish the review/);
    assert.doesNotMatch(frame(), /grep \/search\/ +Running/);

    entry.status = "completed";
    inspector.invalidate();
    assert.match(frame(), /Completed/);
    assert.doesNotMatch(frame(), /Could not finish the review/);
    inspector.handleInput?.("c");
    assert.equal(cancels, 1);
    assert.match(frame(), /new tail/);
    tui.terminal.rows = 2;
    assert.ok(inspector.render(12).length <= 2);
    assert.ok(inspector.render(12).every((line) => visibleWidth(line) <= 12));
    process.stderr.write("review-inspector-assertions-passed\n");
  });
}
