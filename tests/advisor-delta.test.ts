import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ADVISOR_NOTE_CUSTOM_TYPE,
  buildTranscriptDelta,
  chunkDeltaBlocks,
  type SessionEntryLike,
} from "../extensions/lib/advisor/delta.ts";

describe("advisor/delta", () => {
  it("advances cursor incrementally across turns", () => {
    const entries: SessionEntryLike[] = [
      { id: "e1", type: "message", message: { role: "user", content: "Fix bug" } },
      {
        id: "e2",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "Checking file" }] },
      },
    ];

    const first = buildTranscriptDelta(entries, undefined, { includeReasoning: true, cwd: "/repo" });
    assert.equal(first.nextCursorId, "e2");
    assert.equal(first.entryCount, 2);
    assert.equal(first.messages.length, 1);
    assert.match(first.messages[0], /Fix bug/);
    assert.match(first.messages[0], /Checking file/);

    const empty = buildTranscriptDelta(entries, first.nextCursorId, { includeReasoning: true });
    assert.equal(empty.messages.length, 0);
    assert.equal(empty.nextCursorId, "e2");

    const updated: SessionEntryLike[] = [
      ...entries,
      {
        id: "e3",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "read",
          content: [{ type: "text", text: "const x = 1;" }],
        },
      },
    ];
    const second = buildTranscriptDelta(updated, first.nextCursorId, { includeReasoning: true });
    assert.equal(second.nextCursorId, "e3");
    assert.equal(second.entryCount, 1);
    assert.doesNotMatch(second.messages[0], /Fix bug/);
    assert.match(second.messages[0], /const x = 1;/);
  });

  it("includes or omits thinking blocks based on includeReasoning", () => {
    const entries: SessionEntryLike[] = [
      {
        id: "e1",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "secret chain of thought" },
            { type: "text", text: "final reply" },
          ],
        },
      },
    ];

    const withReasoning = buildTranscriptDelta(entries, undefined, { includeReasoning: true });
    assert.match(withReasoning.messages[0], /<thinking>/);
    assert.match(withReasoning.messages[0], /secret chain of thought/);

    const withoutReasoning = buildTranscriptDelta(entries, undefined, { includeReasoning: false });
    assert.doesNotMatch(withoutReasoning.messages[0], /secret chain of thought/);
    assert.match(withoutReasoning.messages[0], /final reply/);
  });

  it("filters out prior advisor-note entries and inline <advisory> blocks", () => {
    const entries: SessionEntryLike[] = [
      {
        id: "e1",
        type: "custom_message",
        customType: ADVISOR_NOTE_CUSTOM_TYPE,
        content: '<advisory severity="concern">old note</advisory>',
      },
      {
        id: "e2",
        type: "message",
        message: {
          role: "custom",
          customType: ADVISOR_NOTE_CUSTOM_TYPE,
          content: "another old note",
        },
      },
      {
        id: "e3",
        type: "message",
        message: {
          role: "user",
          content: '<advisory severity="nit">quoted</advisory>\nActual user message',
        },
      },
    ];

    const delta = buildTranscriptDelta(entries, undefined, { includeReasoning: true });
    assert.equal(delta.entryCount, 1);
    assert.doesNotMatch(delta.messages[0], /old note/);
    assert.doesNotMatch(delta.messages[0], /quoted/);
    assert.match(delta.messages[0], /Actual user message/);
  });

  it("truncates large tool results with a read/grep hint", () => {
    const big = "A".repeat(6000);
    const entries: SessionEntryLike[] = [
      {
        id: "e1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "bash",
          content: [{ type: "text", text: big }],
        },
      },
    ];

    const delta = buildTranscriptDelta(entries, undefined, {
      includeReasoning: true,
      toolResultMaxBytes: 200,
    });
    assert.match(delta.messages[0], /truncated 5800 bytes/);
    assert.match(delta.messages[0], /use read\/grep/);
  });

  it("splits oversized deltas and single oversized multibyte entries by UTF-8 bytes", () => {
    const blocks = ["x".repeat(60), "y".repeat(60), "z".repeat(60)];
    const chunks = chunkDeltaBlocks(blocks, 100);
    assert.equal(chunks.length, 3);

    const entries: SessionEntryLike[] = blocks.map((b, i) => ({
      id: `e${i}`,
      type: "message",
      message: { role: "user", content: b },
    }));
    const delta = buildTranscriptDelta(entries, undefined, {
      includeReasoning: true,
      chunkMaxBytes: 150,
    });
    assert.equal(delta.messages.length, 3);
    assert.match(delta.messages[0], /part="1\/3"/);
    assert.match(delta.messages[2], /part="3\/3"/);

    // Single oversized multibyte entry (each emoji is 4 UTF-8 bytes).
    const bigMulti: SessionEntryLike[] = [
      { id: "m1", type: "message", message: { role: "user", content: "🚀".repeat(80) } },
    ];
    const longCwd = `/Users/dev/project&"<test>/` + "segment/".repeat(20);
    const multiDelta = buildTranscriptDelta(bigMulti, undefined, {
      includeReasoning: true,
      cwd: longCwd,
      chunkMaxBytes: 420,
    });
    assert.ok(multiDelta.messages.length >= 2);
    for (const msg of multiDelta.messages) {
      assert.match(msg, /&amp;&quot;&lt;test&gt;/);
      assert.ok(Buffer.byteLength(msg, "utf8") <= 420);
    }
  });
});
