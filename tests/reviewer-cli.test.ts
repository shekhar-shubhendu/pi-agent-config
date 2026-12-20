import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { stripAnsi } from "../extensions/lib/status-ui.ts";

interface CapturedRequest {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
  tools?: Array<{ function?: { name?: string } }>;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
      .join("\n");
  }
  return "";
}

function sendSse(res: import("node:http").ServerResponse, chunks: unknown[]) {
  res.setHeader("Content-Type", "text/event-stream");
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  res.end(body);
}

test(
  "reviewer persists toggle and model across sessions, gates command and tool launches, and uses the configured code-review skill",
  { timeout: 60000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-e2e-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));

    // Create a project-local code-review skill to verify skill detection & usage.
    const skillDir = join(dir, "skills", "code-review");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: code-review",
        "description: Run a structured code review for changes.",
        "---",
        "",
        "# Custom Skill Review Protocol",
        "SKILL_SENTINEL_MARKER: Always follow this custom skill.",
      ].join("\n"),
    );

    const captured: CapturedRequest[] = [];

    const server = createServer(async (req, res) => {
      if (req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as CapturedRequest;
      captured.push(body);

      if (body.model === "reviewer-model") {
        sendSse(res, [
          {
            id: "rev-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "reviewer-model",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "VERDICT: Approve — looks solid from reviewer-model." },
                finish_reason: "stop",
              },
            ],
          },
        ]);
        return;
      }

      // Main model: call the `review` tool when asked to review its work.
      const lastMsg = body.messages[body.messages.length - 1];
      if (lastMsg?.role === "user" && messageText(lastMsg.content).includes("call-review-tool")) {
        sendSse(res, [
          {
            id: "main-tc-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "main-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_review_1",
                      type: "function",
                      function: {
                        name: "review",
                        arguments: JSON.stringify({ target: "unstaged", focus: "edge cases" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ]);
        return;
      }

      // After tool result returns, acknowledge reviewer feedback.
      const toolReply = body.messages.findLast((m) => m.role === "tool");
      const ack = toolReply
        ? `Received review: ${messageText(toolReply.content)}`
        : "Main model response.";
      sendSse(res, [
        {
          id: "main-2",
          object: "chat.completion.chunk",
          created: 1,
          model: "main-model",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: ack },
              finish_reason: "stop",
            },
          ],
        },
      ]);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });

    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const provider = "rev-test";
    const models = ["main-model", "reviewer-model"].map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: ["text"],
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 4096,
    }));

    await writeFile(
      join(dir, "litellm.json"),
      JSON.stringify({ baseUrl, provider, apiKeyEnv: "MOCK_REV_KEY" }),
    );
    await writeFile(join(dir, "litellm-models.json"), JSON.stringify({ baseUrl, provider, models }));

    const litellm = fileURLToPath(new URL("../extensions/litellm.ts", import.meta.url));
    const reviewer = fileURLToPath(new URL("../extensions/reviewer.ts", import.meta.url));

    function startSession(extraArgs: string[] = []) {
      const child = spawn(
        "pi",
        [
          "--agent-dir",
          dir,
          "-ne",
          "-e",
          litellm,
          "-e",
          reviewer,
          "-ns",
          ...extraArgs,
          "--no-session",
          "--mode",
          "rpc",
          "--model",
          `${provider}/main-model`,
        ],
        {
          cwd: dir,
          env: (() => {
            const env = { ...process.env, MOCK_REV_KEY: "test-key" };
            delete env.PI_REVIEWER_SUBAGENT;
            return env;
          })(),
        },
      );

      const events: Array<Record<string, unknown>> = [];
      const waiters: Array<{ check: (e: Record<string, unknown>) => boolean; resolve: (e: Record<string, unknown>) => void }> = [];
      const rl = createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        events.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].check(parsed)) {
            const w = waiters.splice(i, 1)[0];
            w.resolve(parsed);
          }
        }
      });

      const send = (msg: unknown) => child.stdin.write(`${JSON.stringify(msg)}\n`);
      const waitFor = (check: (e: Record<string, unknown>) => boolean) => {
        const existing = events.find(check);
        if (existing) return Promise.resolve(existing);
        return new Promise<Record<string, unknown>>((resolve) => {
          waiters.push({ check, resolve });
        });
      };
      const waitForNew = (check: (e: Record<string, unknown>) => boolean) =>
        new Promise<Record<string, unknown>>((resolve) => {
          waiters.push({ check, resolve });
        });

      return { child, send, waitFor, waitForNew, events };
    }

    // Session 1: with custom code-review skill enabled
    const s1 = startSession(["--skill", skillDir]);
    t.after(() => { s1.child.kill(); });

    await s1.waitFor((e) => e.method === "setStatus" && stripAnsi(String(e.statusText ?? "")).trim() === "◎ Reviewer session");

    // 1. Configure reviewer model interactively via /review model (select dialog)
    const selectDialogPromise = s1.waitForNew(
      (e) => e.type === "extension_ui_request" && e.method === "select" && e.title === "Select reviewer model",
    );
    const statusAfterModel = s1.waitForNew(
      (e) => e.method === "setStatus" && stripAnsi(String(e.statusText ?? "")).trim() === "◎ Reviewer reviewer-model",
    );
    s1.send({ type: "prompt", message: "/review model" });
    const selectDialog = await selectDialogPromise;
    const options = (selectDialog.options ?? []) as string[];
    assert.ok(options.some((o) => o.startsWith("(Use session default)")), "selector should offer session default");
    assert.ok(options.includes(`${provider}/reviewer-model`), "selector should list available reviewer-model");
    s1.send({ type: "extension_ui_response", id: selectDialog.id, value: `${provider}/reviewer-model` });
    await statusAfterModel;

    const persisted = JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(persisted.reviewer, { model: `${provider}/reviewer-model` });

    // 2. Trigger /review staged -> must launch subagent on reviewer-model using the code-review skill
    const reviewMsgPromise = s1.waitForNew(
      (e) =>
        e.type === "message_end" &&
        typeof e.message === "object" &&
        e.message !== null &&
        (e.message as { customType?: string }).customType === "reviewer-result",
    );
    s1.send({ type: "prompt", message: "/review staged" });
    const reviewMsgEvent = await reviewMsgPromise;

    const revReqsAfterCmd = captured.filter((r) => r.model === "reviewer-model");
    assert.equal(revReqsAfterCmd.length, 1, "reviewer subagent should have called reviewer-model");
    const cmdSubagentUserText = revReqsAfterCmd[0].messages.map((m) => messageText(m.content)).join("\n");
    assert.match(cmdSubagentUserText, /<skill name="code-review"/);
    assert.match(cmdSubagentUserText, /SKILL_SENTINEL_MARKER/);
    assert.match(cmdSubagentUserText, /git diff --cached/);
    // Subagent must NOT expose the `review` tool recursively.
    const subagentToolNames = (revReqsAfterCmd[0].tools ?? []).map((tool) => tool.function?.name);
    assert.equal(subagentToolNames.includes("review"), false, "reviewer subagent must not have recursive review tool");

    const customMsg = reviewMsgEvent.message as { content?: string };
    assert.match(customMsg.content ?? "", /VERDICT: Approve/);

    // 3. Main model invokes the `review` tool to review its work.
    // The tool returns immediately with async guidance; findings arrive as a
    // posted message that starts the next turn, so wait for that message.
    const toolReviewMsgPromise = s1.waitForNew(
      (e) =>
        e.type === "message_end" &&
        typeof e.message === "object" &&
        e.message !== null &&
        (e.message as { customType?: string }).customType === "reviewer-result",
    );
    const toolAckPromise = s1.waitForNew(
      (e) =>
        e.type === "message_end" &&
        typeof e.message === "object" &&
        e.message !== null &&
        (e.message as { role?: string }).role === "assistant" &&
        messageText((e.message as { content?: unknown }).content).includes("Review started in the background"),
    );
    s1.send({ type: "prompt", message: "Please call-review-tool on your work." });
    const toolAckEvent = await toolAckPromise;
    const toolAckText = messageText((toolAckEvent.message as { content?: unknown }).content);
    assert.match(toolAckText, /Do not sleep, poll or call `review` again/);
    const toolReviewMsgEvent = await toolReviewMsgPromise;

    const revReqsAfterTool = captured.filter((r) => r.model === "reviewer-model");
    assert.equal(revReqsAfterTool.length, 2, "model tool call should spawn reviewer subagent on reviewer-model");
    const toolSubagentText = revReqsAfterTool[1].messages.map((m) => messageText(m.content)).join("\n");
    assert.match(toolSubagentText, /<skill name="code-review"/);
    assert.match(toolSubagentText, /edge cases/);
    assert.match(toolSubagentText, /unstaged/i);

    const toolMsg = toolReviewMsgEvent.message as { content?: string };
    assert.match(toolMsg.content ?? "", /VERDICT: Approve/);

    const isNotify = (event: Record<string, unknown>, prefix: string) =>
      event.method === "notify" && String(event.message ?? "").startsWith(prefix);
    const offNotice = s1.waitForNew((e) => isNotify(e, "Reviewer off."));
    s1.send({ type: "prompt", message: "/review off" });
    await offNotice;
    assert.deepEqual(JSON.parse(await readFile(join(dir, "settings.json"), "utf8")).reviewer, {
      model: `${provider}/reviewer-model`, enabled: false,
    });
    s1.child.kill();

    // Session 2 starts disabled and blocks launches from both the command and tool.
    const s2 = startSession();
    t.after(() => s2.child.kill());
    await s2.waitFor((e) => e.method === "setStatus" && stripAnsi(String(e.statusText ?? "")).trim() === "○ Reviewer off");
    const disabledStatus = s2.waitForNew((e) => isNotify(e, "Reviewer: off\n"));
    s2.send({ type: "prompt", message: "/review status" });
    assert.match(String((await disabledStatus).message), /Reviewer model:.*reviewer-model/);
    assert.match(String((await disabledStatus).message), /Bash.*not a sandbox/);
    const blockedCommand = s2.waitForNew((e) => isNotify(e, "Reviewer is off."));
    s2.send({ type: "prompt", message: "/review staged" });
    await blockedCommand;
    const blockedTool = s2.waitForNew((e) => e.type === "tool_execution_end" && e.toolName === "review");
    const endOfTurn = s2.waitForNew((e) => e.type === "agent_end");
    s2.send({ type: "prompt", message: "Please call-review-tool while Reviewer is off." });
    const toolResult = await blockedTool;
    assert.equal(toolResult.isError, true);
    assert.match(messageText((toolResult.result as { content?: unknown })?.content), /Reviewer is off/);
    await endOfTurn;
    assert.equal(captured.filter((r) => r.model === "reviewer-model").length, 2);

    const onNotice = s2.waitForNew((e) => isNotify(e, "Reviewer on."));
    s2.send({ type: "prompt", message: "/review on" });
    await onNotice;
    const reenabledReview = s2.waitForNew(
      (e) => e.type === "message_end" && (e.message as { customType?: string })?.customType === "reviewer-result",
    );
    s2.send({ type: "prompt", message: "/review staged" });
    await reenabledReview;
    assert.equal(captured.filter((r) => r.model === "reviewer-model").length, 3);

    const statusAfterClear = s2.waitForNew((e) => e.method === "setStatus" && stripAnsi(String(e.statusText ?? "")).trim() === "◎ Reviewer session");
    s2.send({ type: "prompt", message: "/review model clear" });
    await statusAfterClear;
    const clearedSettings = JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(clearedSettings.reviewer, { enabled: true });
    s2.child.kill();
  },
);

test(
  "reviewer shows litellm-router auto picked model in reviewing status, keeps chat responsive during /review, and supports /review cancel",
  { timeout: 60000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-auto-bg-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));

    let reviewRequests = 0;
    let notifyFirstReviewStarted: (() => void) | undefined;
    const firstReviewInFlight = new Promise<void>((resolve) => {
      notifyFirstReviewStarted = resolve;
    });
    let firstReviewReleaseGate: (() => void) | undefined;
    const firstReviewCanFinish = new Promise<void>((resolve) => {
      firstReviewReleaseGate = resolve;
    });

    let secondReviewStartedResolve: (() => void) | undefined;
    const secondReviewStarted = new Promise<void>((resolve) => {
      secondReviewStartedResolve = resolve;
    });

    const server = createServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "main-model" }, { id: "reviewer-model" }] }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;

      // LiteLLM Decisions endpoint picks reviewer-model for auto routing.
      if (req.url === "/v1/decisions") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ answers: [{ type: "choice", name: "route", choice: "reviewer-model" }] }));
        return;
      }

      const model = String(body.model ?? "");
      if (model === "reviewer-model") {
        reviewRequests += 1;
        res.setHeader("Content-Type", "text/event-stream");
        res.flushHeaders();
        // Send initial chunk immediately so pi emits message_start with the routed model.
        res.write(
          `data: ${JSON.stringify({
            id: `rev-${reviewRequests}`,
            object: "chat.completion.chunk",
            created: 1,
            model: "reviewer-model",
            choices: [{ index: 0, delta: { role: "assistant", content: "Inspecting..." }, finish_reason: null }],
          })}\n\n`,
        );

        if (reviewRequests === 1) {
          notifyFirstReviewStarted?.();
          await firstReviewCanFinish;
          if (!res.destroyed) {
            res.write(
              `data: ${JSON.stringify({
                id: "rev-1",
                object: "chat.completion.chunk",
                created: 1,
                model: "reviewer-model",
                choices: [{ index: 0, delta: { content: " VERDICT: Approve" }, finish_reason: "stop" }],
              })}\n\ndata: [DONE]\n\n`,
            );
            res.end();
          }
          return;
        }

        // Second review stays open until /review cancel aborts it.
        secondReviewStartedResolve?.();
        req.on("close", () => {
          if (!res.destroyed) res.end();
        });
        return;
      }

      // Main session model responds immediately to user chat messages.
      sendSse(res, [
        {
          id: "main-chat-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "main-model",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "Main chat is still responsive!" },
              finish_reason: "stop",
            },
          ],
        },
      ]);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });

    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const provider = "rev-auto";
    const models = ["main-model", "reviewer-model"].map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: ["text"],
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 4096,
    }));

    await writeFile(
      join(dir, "litellm.json"),
      JSON.stringify({
        baseUrl,
        provider,
        apiKeyEnv: "MOCK_REV_AUTO_KEY",
        router: {
          enabled: true,
          fallback: "main-model",
          candidates: [
            { id: "main-model", description: "general chat" },
            { id: "reviewer-model", description: "code review" },
          ],
        },
      }),
    );
    await writeFile(join(dir, "litellm-models.json"), JSON.stringify({ baseUrl, provider, models }));

    const litellm = fileURLToPath(new URL("../extensions/litellm.ts", import.meta.url));
    const reviewer = fileURLToPath(new URL("../extensions/reviewer.ts", import.meta.url));

    const childEnv = { ...process.env, MOCK_REV_AUTO_KEY: "test-key" };
    delete childEnv.PI_REVIEWER_SUBAGENT;

    const child = spawn(
      "pi",
      [
        "--agent-dir",
        dir,
        "-ne",
        "-e",
        litellm,
        "-e",
        reviewer,
        "-ns",
        "--no-session",
        "--mode",
        "rpc",
        "--model",
        `${provider}/main-model`,
      ],
      { cwd: dir, env: childEnv },
    );
    t.after(() => {
      child.kill();
    });

    const events: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      check: (e: Record<string, unknown>) => boolean;
      resolve: (e: Record<string, unknown>) => void;
    }> = [];
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      events.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].check(parsed)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(parsed);
        }
      }
    });

    const send = (msg: unknown) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitFor = (check: (e: Record<string, unknown>) => boolean) => {
      const existing = events.find(check);
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((resolve) => {
        waiters.push({ check, resolve });
      });
    };
    const waitForNew = (check: (e: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.push({ check, resolve });
      });

    await waitFor((e) => e.method === "setStatus" && stripAnsi(String(e.statusText ?? "")).trim() === "◎ Reviewer session");

    // 1. Configure reviewer to use litellm-router auto
    const autoConfigured = waitForNew((e) => e.method === "setStatus" && stripAnsi(String(e.statusText ?? "")).trim() === "◎ Reviewer auto");
    send({ type: "prompt", message: `/review model ${provider}/auto` });
    await autoConfigured;

    // 2. Start /review staged; wait for routed model to appear in footer status AND widget
    const routedStatusPromise = waitForNew(
      (e) => e.method === "setStatus" && stripAnsi(String(e.statusText ?? "")).trim() === "◉ Reviewer reviewing (auto → reviewer-model)…",
    );
    const routedWidgetPromise = waitForNew(
      (e) =>
        e.method === "setWidget" &&
        e.widgetKey === "reviewer" &&
        Array.isArray(e.widgetLines) &&
        e.widgetLines.some((line) => typeof line === "string" && stripAnsi(line).includes("auto → reviewer-model")),
    );
    const reviewMsgPromise = waitForNew(
      (e) =>
        e.type === "message_end" &&
        typeof e.message === "object" &&
        e.message !== null &&
        (e.message as { customType?: string }).customType === "reviewer-result",
    );

    send({ type: "prompt", message: "/review staged" });
    await firstReviewInFlight;
    await routedStatusPromise;
    await routedWidgetPromise;

    // 3. While the review is STILL in-flight, send a normal chat message — must NOT be blocked!
    const chatAgentEnd = waitForNew((e) => e.type === "agent_end");
    send({ type: "prompt", message: "Hello while review runs" });
    const chatEndEvent = await chatAgentEnd;
    const chatMessages = (chatEndEvent.messages ?? []) as Array<{ role?: string; content?: unknown }>;
    const chatReply = chatMessages.findLast((m) => m.role === "assistant");
    assert.match(messageText(chatReply?.content), /Main chat is still responsive!/);

    // 4. Release the first review and confirm it posts its result and restores footer status
    const idleAfterFirst = waitForNew((e) => e.method === "setStatus" && stripAnsi(String(e.statusText ?? "")).trim() === "◎ Reviewer auto");
    firstReviewReleaseGate?.();
    const reviewMsg = await reviewMsgPromise;
    assert.match((reviewMsg.message as { content?: string }).content ?? "", /VERDICT: Approve/);
    await idleAfterFirst;

    // 5. Start a stuck/hanging review and verify /review cancel aborts it cleanly
    const cancelIdlePromise = waitForNew((e) => e.method === "setStatus" && stripAnsi(String(e.statusText ?? "")).trim() === "◎ Reviewer auto");
    const cancelWidgetClear = waitForNew(
      (e) => e.method === "setWidget" && e.widgetKey === "reviewer" && e.widgetLines === undefined,
    );
    send({ type: "prompt", message: "/review unstaged" });
    await secondReviewStarted;
    send({ type: "prompt", message: "/review cancel" });
    await cancelIdlePromise;
    await cancelWidgetClear;

    child.kill();
  },
);
