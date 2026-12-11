import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
  DEFAULT_ADVISOR_CONFIG,
  type AdvisorConfig,
  type AdvisorUsageRecord,
} from "../extensions/lib/advisor/config.ts";
import {
  AdvisorRuntime,
  type AcceptedAdvisorNote,
  type RunAgentLoopFn,
} from "../extensions/lib/advisor/runtime.ts";

const FAKE_MODEL = { provider: "test", id: "advisor-1" } as any;

function makeAssistantMessage(extra: Record<string, unknown> = {}): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    stopReason: "stop",
    usage: { input: 100, output: 20, totalTokens: 120, cost: { total: 0.002 } },
    timestamp: Date.now(),
    ...extra,
  } as any;
}

function makeRuntime(opts: {
  runLoop: RunAgentLoopFn;
  config?: Partial<AdvisorConfig>;
  readOnlyTools?: AgentTool<any>[];
  numericBacklogTimeoutMs?: number;
  onBatchCompleted?: (cursorId: string | undefined) => void;
  onBatchFailed?: (cursorId: string | undefined) => void;
}) {
  const accepted: AcceptedAdvisorNote[] = [];
  const usages: AdvisorUsageRecord[] = [];
  const config: AdvisorConfig = { ...DEFAULT_ADVISOR_CONFIG, enabled: true, ...opts.config };

  const runtime = new AdvisorRuntime({
    baseSystemPrompt: "Base prompt",
    projectContext: "Project rules from AGENTS.md",
    readOnlyTools: opts.readOnlyTools ?? [],
    runLoop: opts.runLoop,
    streamFn: (() => {
      throw new Error("streamFn should not be called by stubbed runLoop");
    }) as any,
    resolveModel: () => ({ model: FAKE_MODEL, label: "test/advisor-1" }),
    getConfig: () => config,
    onNoteAccepted: (note) => accepted.push(note),
    onUsage: (rec) => usages.push(rec),
    onBatchCompleted: opts.onBatchCompleted,
    onBatchFailed: opts.onBatchFailed,
    numericBacklogTimeoutMs: opts.numericBacklogTimeoutMs ?? 50,
  });

  return { runtime, accepted, usages, config };
}

describe("advisor/runtime", () => {
  it("commits returned SDK history without mutating input context and passes it to subsequent batches", async () => {
    const readTool: AgentTool<any> = {
      name: "read",
      label: "Read",
      description: "Read file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      execute: async (_id, params) => ({
        content: [{ type: "text", text: `contents of ${params.path}` }],
        details: {},
      }),
    };

    const seenContextLengths: number[] = [];
    const completedCursors: (string | undefined)[] = [];

    // Mirrors Pi 1.9.1 runAgentLoop: does NOT mutate `context.messages`, returns newly produced messages.
    const runLoop: RunAgentLoopFn = async (prompts, context, _config, emit, signal) => {
      seenContextLengths.push(context.messages.length);
      const read = context.tools!.find((t) => t.name === "read")!;
      const advise = context.tools!.find((t) => t.name === "advise")!;

      if (seenContextLengths.length === 1) {
        await read.execute("tc1", { path: "src/app.ts" }, signal);
        const m1 = makeAssistantMessage({ content: [{ type: "text", text: "checked app.ts" }] });
        await emit({ type: "turn_end", message: m1, toolResults: [] } as AgentEvent);

        const r2 = await advise.execute(
          "tc2",
          { note: "src/app.ts: unhandled promise rejection", severity: "concern" },
          signal,
        );
        assert.match((r2.content[0] as any).text, /Accepted/);
        const m2 = makeAssistantMessage({ content: [{ type: "text", text: "advised" }] });
        await emit({ type: "turn_end", message: m2, toolResults: [] } as AgentEvent);
        return [...prompts, m1, m2];
      }

      // Second batch must see system + batch 1 user prompt + m1 + m2 = 4 messages.
      const m3 = makeAssistantMessage({ content: [{ type: "text", text: "turn 2 ok" }] });
      await emit({ type: "turn_end", message: m3, toolResults: [] } as AgentEvent);
      return [...prompts, m3];
    };

    const { runtime, accepted, usages } = makeRuntime({
      runLoop,
      readOnlyTools: [readTool],
      onBatchCompleted: (c) => completedCursors.push(c),
    });

    runtime.enqueue({ reviewedTurn: 1, messages: ["<transcript-delta>turn 1</transcript-delta>"], cursorId: "e1" });
    await runtime.waitForBacklog("strict");

    runtime.enqueue({ reviewedTurn: 2, messages: ["<transcript-delta>turn 2</transcript-delta>"], cursorId: "e2" });
    await runtime.waitForBacklog("strict");

    assert.deepEqual(seenContextLengths, [1, 4]);
    assert.deepEqual(completedCursors, ["e1", "e2"]);
    assert.equal(accepted.length, 1);
    assert.equal(usages.length, 3);
    assert.equal(runtime.getMessages().length, 6);
    runtime.dispose();
  });

  it("coalesces multiple queued deltas while busy into a single follow-up batch", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const seenBatches: string[][] = [];

    const runLoop: RunAgentLoopFn = async (prompts, _context, _config, emit) => {
      seenBatches.push(prompts.map((p) => String((p as any).content)));
      if (seenBatches.length === 1) {
        await firstGate;
      }
      const m = makeAssistantMessage();
      await emit({ type: "turn_end", message: m, toolResults: [] } as AgentEvent);
      return [...prompts, m];
    };

    const { runtime } = makeRuntime({ runLoop });
    runtime.enqueue({ reviewedTurn: 1, messages: ["delta-1"], cursorId: "e1" });
    await new Promise((r) => setTimeout(r, 10));
    runtime.enqueue({ reviewedTurn: 2, messages: ["delta-2"], cursorId: "e2" });
    runtime.enqueue({ reviewedTurn: 3, messages: ["delta-3"], cursorId: "e3" });

    releaseFirst();
    await runtime.waitForBacklog("strict");

    assert.equal(seenBatches.length, 2);
    assert.deepEqual(seenBatches[0], ["delta-1"]);
    assert.deepEqual(seenBatches[1], ["delta-2", "delta-3"]);
    runtime.dispose();
  });

  it("does not commit history on error and reports onBatchFailed", async () => {
    const failedCursors: (string | undefined)[] = [];
    const runLoop: RunAgentLoopFn = async () => {
      throw new Error("provider 500");
    };

    const { runtime } = makeRuntime({
      runLoop,
      onBatchFailed: (c) => failedCursors.push(c),
    });
    const initialLen = runtime.getMessages().length;
    runtime.enqueue({ reviewedTurn: 0, messages: ["delta-err"], cursorId: "e-err" });
    await runtime.waitForBacklog("strict");

    assert.equal(runtime.getMessages().length, initialLen);
    assert.deepEqual(failedCursors, ["e-err"]);
    assert.equal(runtime.getStats().status, "error");
    assert.match(runtime.getStats().lastError ?? "", /provider 500/);
    runtime.dispose();
  });

  it("stops via finishTurn (called before turn_end, matching Pi SDK) at maxStepsPerReview=1", async () => {
    let stepsRun = 0;
    const runLoop: RunAgentLoopFn = async (prompts, _context, config, emit) => {
      const added: AgentMessage[] = [...prompts];
      for (let i = 0; i < 10; i++) {
        stepsRun += 1;
        const m = makeAssistantMessage();
        added.push(m);
        // Real Pi SDK calls finishTurn BEFORE emitting turn_end.
        const decision = await config.finishTurn?.({} as any);
        await emit({ type: "turn_end", message: m, toolResults: [] } as AgentEvent);
        if (decision?.action === "end") break;
      }
      return added;
    };

    const { runtime } = makeRuntime({ runLoop, config: { maxStepsPerReview: 1 } });
    runtime.enqueue({ reviewedTurn: 0, messages: ["delta-loop"] });
    await runtime.waitForBacklog("strict");

    assert.equal(stepsRun, 1);
    assert.equal(runtime.getStats().reviewsCompleted, 1);
    runtime.dispose();
  });

  it("drops queued successors when a batch fails so committed cursor stays contiguous", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const completed: (string | undefined)[] = [];
    const failed: (string | undefined)[] = [];
    let calls = 0;

    const runLoop: RunAgentLoopFn = async () => {
      calls += 1;
      if (calls === 1) {
        await firstGate;
        throw new Error("batch A failed");
      }
      return [];
    };

    const { runtime } = makeRuntime({
      runLoop,
      onBatchCompleted: (c) => completed.push(c),
      onBatchFailed: (c) => failed.push(c),
    });

    runtime.enqueue({ reviewedTurn: 1, messages: ["delta-A"], cursorId: "eA" });
    await new Promise((r) => setTimeout(r, 10));
    runtime.enqueue({ reviewedTurn: 2, messages: ["delta-B"], cursorId: "eB" });

    releaseFirst();
    await runtime.waitForBacklog("strict");

    assert.equal(calls, 1);
    assert.deepEqual(failed, ["eA"]);
    assert.deepEqual(completed, []);
    runtime.dispose();
  });

  it("enforces timeout even if provider ignores AbortSignal and discards late advise calls", async () => {
    let lateAdviseTool: AgentTool<any> | undefined;
    const runLoop: RunAgentLoopFn = async (_prompts, context) => {
      lateAdviseTool = context.tools!.find((t) => t.name === "advise");
      // Never resolves, ignoring AbortSignal completely.
      return new Promise<AgentMessage[]>(() => {});
    };

    const { runtime, accepted } = makeRuntime({
      runLoop,
      config: { timeoutMs: 40 },
    });

    const t0 = Date.now();
    runtime.enqueue({ reviewedTurn: 0, messages: ["hung-delta"] });
    await runtime.waitForBacklog("strict");
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 500, `expected timeout to release quickly, took ${elapsed}ms`);
    assert.equal(runtime.getStats().status, "error");
    assert.match(runtime.getStats().lastError ?? "", /timed out/);

    // Even if the hung provider later tries to call advise, it is discarded.
    const lateRes = await lateAdviseTool!.execute("late", {
      note: "src/x.ts: late note",
      severity: "blocker",
    });
    assert.match((lateRes.content[0] as any).text, /cancelled/i);
    assert.equal(accepted.length, 0);
    runtime.dispose();
  });

  it("waitForBacklog respects numeric timeout, strict cap, and abort signal", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const runLoop: RunAgentLoopFn = async (prompts, _context, _config, _emit, signal) => {
      await new Promise<void>((resolve) => {
        gate.then(resolve);
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return prompts;
    };

    const { runtime } = makeRuntime({ runLoop, numericBacklogTimeoutMs: 40 });
    runtime.enqueue({ reviewedTurn: 0, messages: ["d1"] });
    runtime.enqueue({ reviewedTurn: 1, messages: ["d2"] });

    const t0 = Date.now();
    await runtime.waitForBacklog(1);
    assert.ok(Date.now() - t0 >= 30);

    // Strict wait with optional ceiling releases without an abort signal.
    const tCap = Date.now();
    await runtime.waitForBacklog("strict", undefined, 30);
    assert.ok(Date.now() - tCap < 300);

    // Strict honors abort signal immediately.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    const t1 = Date.now();
    await runtime.waitForBacklog("strict", ac.signal);
    assert.ok(Date.now() - t1 < 500);

    release();
    runtime.dispose();
  });
});
