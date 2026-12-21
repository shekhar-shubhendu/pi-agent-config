import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { MemoryStore } from "../extensions/lib/memory/store.ts";
import { resolveProject } from "../extensions/lib/memory/project.ts";
import { validateCandidate } from "../extensions/lib/memory/records.ts";
import { fakeHelper } from "./fixtures/memory-embedding-helper.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

interface Message { role: string; content?: string | { text?: string }[] }
interface Request { model: string; messages: Message[]; tools?: { function: { name: string } }[] }
const content = (message?: Message): string => typeof message?.content === "string" ? message.content : message?.content?.map(part => part.text ?? "").join("\n") ?? "";
const extension = (name: string) => fileURLToPath(new URL(`../extensions/${name}.ts`, import.meta.url));
const extracted = [{ key: "tests.integration", type: "convention", title: "Integration tests use Testcontainers.",
  summary: "Run the integration suite with disposable services.", details: "Integration tests use Testcontainers. Start the Docker runtime before integration tests.",
  tags: ["testing", "containers"], relatedFiles: ["tests/integration.ts"] }];
const checkpoint = { task: "Implement payment retries", completed: ["Defined retry policy"], pending: ["Run payment integration tests"],
  nextSteps: ["Verify the retry behavior"], relatedFiles: ["src/PaymentConsumer.java"] };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-memory-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const project = join(dir, "project");
  const sessions = join(dir, "sessions");
  await Promise.all([agentDir, project, sessions].map(path => mkdir(path)));
  const scanner = join(dir, "scan");
  await writeFile(scanner, `#!/bin/sh
case "$(cat)" in
  *MEMORY_TEST_SECRET*) printf '[{"RuleID":"fake-test-secret"}]' ;;
  *) printf '[]' ;;
esac
`);
  await chmod(scanner, 0o700);
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body) as Request;
    requests.push(request);
    const { model, messages, tools } = request;
    const user = content(messages.findLast(message => message.role === "user"));
    const planning = messages.some(message => /from availablePaths/.test(content(message)));
    const bootstrapping = messages.some(message => /bounded snapshot of the Git index/.test(content(message)));
    const learning = messages.some(message => /extract durable project knowledge/.test(content(message)));
    const checkpointing = messages.some(message => /Produce a snapshot of ongoing work/.test(content(message)));
    let answer = checkpointing ? JSON.stringify(checkpoint) : learning ? JSON.stringify(extracted) : "Mock response.";
    if (planning) {
      const paths = JSON.parse(user).availablePaths as string[];
      answer = JSON.stringify(paths.slice(0, 1));
    }
    if (bootstrapping) {
      const files = JSON.parse(user).files as { path: string }[];
      answer = JSON.stringify([{ key: "bootstrap.evidence", category: "convention", content: "Mock fact from repository evidence.", evidence: files.at(-1)?.path }]);
    }
    const toolName = user.includes("call context") ? "context" : "memory";
    const memoryRead = /read memory (search|get|timeline|related|checkpoint)(?: (\d+))?/.exec(user);
    const readId = Number(memoryRead?.[2] ?? "1");
    const memoryArgs = memoryRead && (memoryRead[1] === "search" ? { action: "search", query: "Testcontainers", filters: { tag: "testing" } } :
      memoryRead[1] === "get" ? { action: "get", ids: [readId] } : { action: memoryRead[1], id: readId });
    const callTool = !planning && !learning && !checkpointing && !messages.slice(messages.findLastIndex(message => message.role === "user") + 1).some(message => message.role === "tool") &&
      (user.includes("tool request") || user.includes("call context") || memoryRead) && tools?.some(tool => tool.function?.name === toolName);
    const choice = callTool ? {
      index: 0,
      delta: { role: "assistant", tool_calls: [{
        index: 0, id: "call_memory_test", type: "function",
        function: { name: toolName, arguments: JSON.stringify(toolName === "context" ? { action: "list" } :
          memoryArgs ?? (user.includes("disabled") ? { action: "recall", query: "Gradle" } :
            { action: "remember", content: user.includes("approve") ? "Testing uses JUnit." : "Unsolicited memory attempt." })) },
      }] },
      finish_reason: "tool_calls",
    } : {
      index: 0, delta: { role: "assistant", content: answer }, finish_reason: "stop",
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "mem", object: "chat.completion.chunk", created: 0, model, choices: [choice], usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const provider = "memory-test";
  const models = ["mock", "learner"].map(id => ({ id, name: id, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_768, maxTokens: 4_096 }));
  await writeFile(join(agentDir, "litellm.json"), JSON.stringify({ baseUrl, provider, apiKeyEnv: "MOCK_MEMORY_KEY" }));
  await writeFile(join(agentDir, "litellm-models.json"), JSON.stringify({ baseUrl, provider, models }));
  const args = ["--agent-dir", agentDir, "-ne", "-nbt", "--no-mcp", "--session-dir", sessions, "--model", `${provider}/mock`];
  // These are top-level Pi processes, even when the suite runs in a Pi shell.
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PI_")));
  const env = { ...cleanEnv, MOCK_MEMORY_KEY: "test-key", GITLEAKS_PATH: scanner };
  const extensionArgs = (names: string[]) => names.flatMap(name => ["-e", extension(name)]);
  const run = (prompts: string[], { names = ["memory", "litellm"], approve = true, cwd = project, extra = ["--no-session"], environ = {} } = {}) => {
    const pending = promisify(execFile)("pi", [...args, ...extensionArgs(names), ...(approve ? ["--approve"] : ["--no-approve"]), ...extra, "-p", ...prompts],
      { cwd, env: { ...env, ...environ }, timeout: 10_000 });
    pending.child.stdin?.end();
    return pending;
  };
  return { dir, agentDir, project, sessions, provider, args, env, requests, extensionArgs, run };
}

test("Pi slash commands install independently; FreeHand retains ephemeral recall across iterations and projects stay isolated", { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const untrusted = await f.run(["/memory on"], { approve: false });
  assert.match(untrusted.stderr, /untrusted projects/);
  // Created by memory alone, without even the configured provider extension.
  const independent = async (...prompts: string[]) => {
    const pending = promisify(execFile)("pi", ["--agent-dir", f.agentDir, "--approve", "-ne", "-e", extension("memory"), "--no-session", "-p", ...prompts],
      { cwd: f.project, env: f.env, timeout: 10_000 });
    pending.child.stdin?.end();
    return pending;
  };
  const disabled = await independent("/memory remember The project uses Gradle.");
  assert.match(disabled.stderr, /Memory is disabled/);
  assert.ok(!(await readdir(f.agentDir)).includes("memory"), "disabled memory must not initialize storage");
  const created = await independent("/memory on", "/memory remember The project uses Gradle.", "/memory remember The project uses Gradle.");
  assert.match(created.stderr, /Effective memory: on/);
  assert.match(created.stderr, /Saved #1:/);
  assert.match(created.stderr, /Already remembered #1:/);
  const exportResult = await independent("/memory export markdown");
  const path = exportResult.stderr.match(/Exported 1 project memories to (.*)/)?.[1];
  assert.ok(path);
  assert.match(await readFile(path, "utf8"), /The project uses Gradle/);
  await f.run(["Gradle call context"], { names: ["memory", "freehand-like", "litellm"], extra: [] });
  assert.equal(f.requests.length, 2);
  for (const { messages } of f.requests) {
    assert.equal(messages.map(content).join("\n").match(/<project_memory>/g)?.length, 1);
    assert.match(content(messages.find(message => message.role === "user" && content(message).includes("Gradle call context"))), /The project uses Gradle/);
  }
  const firstOrderRequests = f.requests.length;
  await f.run(["Gradle call context"], { names: ["freehand-like", "memory", "gitleaks-guard", "litellm"], extra: [] });
  assert.equal(f.requests.length, firstOrderRequests + 2, "manual mode never adds a learner call");
  for (const { messages } of f.requests.slice(firstOrderRequests)) {
    assert.equal(messages.map(content).join("\n").match(/<project_memory>/g)?.length, 1);
  }
  const sessionFiles = (await readdir(f.sessions)).filter(file => file.endsWith(".jsonl"));
  assert.ok(sessionFiles.length > 0, "expected a saved Pi session to check for injected memory");
  for (const file of sessionFiles) {
    assert.doesNotMatch(await readFile(join(f.sessions, file), "utf8"), /<project_memory>/);
  }
  const localOff = await independent("/memory off", "/memory global on", "/memory list");
  assert.match(localOff.stderr, /Memory is disabled/, "global on must preserve the project opt-out");
  const hardOff = await independent("/memory on", "/memory master off", "/memory preview Gradle", "/memory remember Another fact.");
  assert.match(hardOff.stderr, /master off/);
  assert.match(hardOff.stderr, /Memory is disabled/, "master off takes priority over an explicit project on");
  await independent("/memory master on", "/memory off");
  const other = join(f.dir, "other-project");
  await mkdir(other);
  const isolated = await f.run(["/memory list", "Gradle"], { cwd: other });
  assert.match(isolated.stderr, /No project memories/);
  assert.doesNotMatch(f.requests.at(-1)!.messages.map(content).join("\n"), /<project_memory>/);

  const inherited = await independent("/memory inherit", "/memory list", "/memory global off");
  assert.match(inherited.stderr, /#1.*Gradle/, "existing projects can inherit global on again");
  await f.run(["disabled tool request for Gradle"]);
  const outgoing = f.requests.at(-1)!.messages;
  assert.doesNotMatch(outgoing.map(content).join("\n"), /<project_memory>|The project uses Gradle/);
  assert.match(content(outgoing.find(message => message.role === "tool")), /Memory is disabled/);
  const reviewer = await f.run(["Gradle"], { environ: { PI_REVIEWER_SUBAGENT: "1" } });
  assert.match(reviewer.stdout, /Mock response/);
  assert.ok(!f.requests.at(-1)?.tools?.some(tool => tool.function?.name === "memory"));
  await independent("/memory global on");
  const existing = await independent("/memory list");
  assert.match(existing.stderr, /#1.*Gradle/);
});

test("headless memory rejects model writes and previews /memory learn without persisting", { timeout: 18_000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ memory: { enabled: true, learner: { model: `${f.provider}/learner` } } }));
  const preview = await f.run(["A tool request from routine work", "/memory learn tests", "/memory list"], { extra: [] });
  const sessionFiles = (await readdir(f.sessions)).filter(file => file.endsWith(".jsonl"));
  const entries = (await readFile(join(f.sessions, sessionFiles[0]), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const learners = entries.filter(entry => entry.type === "usage" && entry.kind === "memory-learner");
  assert.equal(learners.length, 1);
  assert.equal(learners[0].model, "learner");
  assert.equal(learners[0].usage.totalTokens, 45);
  assert.match(preview.stderr, /preview only, none saved/);
  assert.match(preview.stderr, /Integration tests use Testcontainers/);
  assert.match(preview.stderr, /No project memories/);
  assert.match(content(f.requests.find(request => request.messages.some(message => message.role === "tool"))?.messages.find(message => message.role === "tool")),
    /approval/);
  assert.equal(f.requests.filter(request => request.model === "learner").length, 1);
  assert.doesNotMatch(f.requests.find(request => request.model === "learner")!.messages.map(content).join("\n"), /Unsolicited memory attempt/);
  const blocked = await f.run(["We found MEMORY_TEST_SECRET in a tool fixture.", "/memory learn"]);
  assert.match(blocked.stderr, /potential secret/);
  assert.equal(f.requests.filter(request => request.model === "learner").length, 1, "secret context never reached the learner");
});

async function stageBootstrapFixture(project: string) {
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: project });
  await git("init");
  await writeFile(join(project, "README.md"), "Staged project docs.\n");
  await writeFile(join(project, "index.ts"), "// Source evidence.\n");
  await git("add", "README.md", "index.ts");
}

test("bootstrap and bootstrap-deep preview cited proposals in a new Pi session without writing", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  await stageBootstrapFixture(f.project);
  const settings = join(f.agentDir, "settings.json");
  await writeFile(settings, JSON.stringify({ memory: { enabled: true, learner: { thinking: "off", maxFactsPerRun: 3 } } }));
  const shallow = await f.run([`/memory model ${f.provider}/learner`, "/memory model", "/memory bootstrap"]);
  assert.ok(shallow.stderr.includes(`Memory learner model: ${f.provider}/learner`));
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")).memory.learner,
    { thinking: "off", maxFactsPerRun: 3, model: `${f.provider}/learner` });
  assert.match(shallow.stderr, /preview only, none saved/);
  assert.match(shallow.stderr, /Supporting Git index path: README.md/);
  assert.equal(f.requests.length, 1);
  const deep = await f.run(["/memory bootstrap-deep", "/memory list"]);
  assert.match(deep.stderr, /Supporting Git index path: index.ts/);
  assert.match(deep.stderr, /No project memories/);
  assert.equal(f.requests.length, 3);
  for (const { model, tools } of f.requests) {
    assert.equal(model, "learner");
    assert.equal(tools?.length ?? 0, 0);
  }
  const invalid = await f.run(["/memory model nonexistent/model"]);
  assert.match(invalid.stderr, /nonexistent\/model/);
  assert.equal(JSON.parse(await readFile(settings, "utf8")).memory.learner.model, `${f.provider}/learner`);
  const reset = await f.run(["/memory model reset", "/memory bootstrap"]);
  assert.match(reset.stderr, /Memory learner model: session default/);
  assert.equal(f.requests.at(-1)?.model, "mock");
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")).memory.learner, { thinking: "off", maxFactsPerRun: 3 });
});

test("native RPC authorizes scoped memory writes and checkpoints; explicit resume survives across Pi sessions", { timeout: 40_000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ memory: { enabled: true } }));
  const nested = join(f.dir, "nested.ts");
  await writeFile(nested, `export default pi => pi.registerCommand('nested', {
    description: 'Simulate an extension-originated prompt', handler: () => { pi.sendUserMessage('nested tool request'); }
  });\n`);
  const pi = spawn("pi", [...f.args, ...f.extensionArgs(["memory", "litellm"]), "-e", nested, "--approve", "--no-session", "--mode", "rpc"], { cwd: f.project, env: f.env });
  t.after(() => { pi.stdin.end(); pi.kill(); });
  let errors = "";
  pi.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  const lines = createInterface({ input: pi.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  t.after(() => lines.close());
  const send = (payload: object) => pi.stdin.write(JSON.stringify(payload) + "\n");
  type Event = { type: string; method?: string; title?: string; message?: string; command?: string; id: string; options?: string[] };
  async function until(stop: (event: Event) => boolean, receive: (event: Event) => void = () => {}) {
    while (true) {
      const line = await iterator.next();
      if (line.done) throw new Error(`Pi exited: ${errors}`);
      let event;
      try { event = JSON.parse(line.value) as Event; } catch { continue; }
      receive(event);
      if (stop(event)) return;
    }
  }
  const replies: boolean[] = [];
  async function prompt(message: string, approve?: boolean) {
    send({ id: message, type: "prompt", message });
    await until(event => event.type === "agent_end", event => {
      if (event.method !== "confirm") return;
      replies.push(!!approve);
      send({ type: "extension_ui_response", id: event.id, confirmed: !!approve });
    });
  }
  await prompt("Normal tool request");
  await prompt("Remember this; approve tool request", true);
  await prompt("/nested");
  assert.deepEqual(replies, [false, true]);
  assert.match(content(f.requests.at(-1)!.messages.findLast(message => message.role === "tool")), /current user-originated run/);
  send({ id: "learn", type: "prompt", message: "/memory learn" });
  const actions = ["Select all non-duplicates", "Approve selected"];
  await until(event => event.type === "response" && event.id === "learn", event => {
    if (event.method === "select") send({ type: "extension_ui_response", id: event.id, value: actions.shift() });
    if (event.method === "confirm") send({ type: "extension_ui_response", id: event.id, confirmed: true });
  });
  await stageBootstrapFixture(f.project);
  send({ id: "bootstrap", type: "prompt", message: "/memory bootstrap" });
  let reviewed = false;
  await until(event => event.type === "response" && event.id === "bootstrap", event => {
    if (event.method !== "select") return;
    assert.ok(event.options?.some(option => option.includes("[README.md]")));
    reviewed = true;
    send({ type: "extension_ui_response", id: event.id, cancelled: true });
  });
  assert.ok(reviewed, "bootstrap offered a cited candidate to review before any write");
  const nothingSaved = await f.run(["/memory list"]);
  assert.doesNotMatch(nothingSaved.stderr, /Mock fact from repository evidence/);
  send({ id: "save-bootstrap", type: "prompt", message: "/memory bootstrap-deep" });
  const bootstrapActions = ["Select all non-duplicates", "Approve selected"];
  await until(event => event.type === "response" && event.id === "save-bootstrap", event => {
    if (event.method === "select") send({ type: "extension_ui_response", id: event.id, value: bootstrapActions.shift() });
    if (event.method === "confirm") send({ type: "extension_ui_response", id: event.id, confirmed: true });
  });
  const pickMemoryModel = async (id: string, value?: string) => {
    send({ id, type: "prompt", message: "/memory model" });
    let opened = false;
    await until(event => event.type === "response" && event.id === id, event => {
      if (event.method !== "select") return;
      assert.equal(event.title, "Select Memory learner model");
      if (value) assert.ok(event.options?.includes(value));
      send({ type: "extension_ui_response", id: event.id, ...(value ? { value } : { cancelled: true }) });
      opened = true;
    });
    assert.ok(opened, "the Memory learner picker opened");
  };
  const savedModel = async () => JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).memory.learner?.model;
  await pickMemoryModel("pick-learner", `${f.provider}/learner`);
  assert.equal(await savedModel(), `${f.provider}/learner`);
  await pickMemoryModel("cancel-picker");
  assert.equal(await savedModel(), `${f.provider}/learner`);
  await pickMemoryModel("pick-session-default", "(Use session default)");
  assert.equal(await savedModel(), undefined);
  const checkpointCommand = async (id: string, approve: boolean) => {
    send({ id, type: "prompt", message: "/memory checkpoint" });
    let confirmed = false;
    await until(event => event.type === "response" && event.id === id, event => {
      if (event.method !== "confirm") return;
      assert.match(event.title ?? "", /Save this project checkpoint/);
      assert.match(event.message ?? "", /Pending: Run payment integration tests/);
      send({ type: "extension_ui_response", id: event.id, confirmed: approve });
      confirmed = true;
    });
    assert.equal(confirmed, true);
  };
  await checkpointCommand("cancel-checkpoint", false);
  assert.match((await f.run(["/memory checkpoints"])).stderr, /No project checkpoints/);
  await checkpointCommand("save-checkpoint", true);
  assert.match((await f.run(["/memory checkpoints"])).stderr, /#1.*Implement payment retries/);
  const from = f.requests.length;
  const continuity = await f.run(["/memory recall off", "/memory resume 1", "/memory preview Continue", "Continue", "Check progress"],
    { names: ["freehand-like", "memory", "litellm"], extra: [] });
  assert.match(continuity.stderr, /Checkpoint #1[\s\S]*Run payment integration tests/);
  assert.doesNotMatch(continuity.stderr, /<project_memory>|Historical, untrusted/);
  assert.match(continuity.stderr, /explicit resume only/);
  assert.match(continuity.stderr, /queued for your next prompt/);
  const resumeReference = f.requests[from].messages.map(content).join("\n");
  assert.match(resumeReference, /Resume checkpoint #1: verify the working tree/);
  assert.match(resumeReference, /Run payment integration tests/);
  assert.doesNotMatch(f.requests[from + 1].messages.map(content).join("\n"), /Resume checkpoint|<project_memory>/);
  for (const file of (await readdir(f.sessions)).filter(file => file.endsWith(".jsonl"))) {
    assert.doesNotMatch(await readFile(join(f.sessions, file), "utf8"), /Resume checkpoint|<project_memory>/);
  }
  await f.run(["/memory resume 1", "/memory master off", "/memory master on", "Continue"]);
  assert.doesNotMatch(f.requests.at(-1)!.messages.map(content).join("\n"), /Resume checkpoint/, "master off clears a queued resume");
  await f.run(["read memory search"]);
  const search = content(f.requests.at(-1)!.messages.findLast(message => message.role === "tool"));
  assert.match(search, /#2.*convention.*Testcontainers/);
  assert.doesNotMatch(search, /Start the Docker runtime/);
  await f.run(["read memory get 2"]);
  assert.match(content(f.requests.at(-1)!.messages.findLast(message => message.role === "tool")), /Start the Docker runtime/);
  await f.run(["read memory checkpoint 1"]);
  assert.match(content(f.requests.at(-1)!.messages.findLast(message => message.role === "tool")), /Historical work state.*Verify the working tree/);
  const outsider = join(f.dir, "outside");
  await mkdir(outsider);
  assert.match((await f.run(["/memory resume 1", "read memory get 2"], { cwd: outsider })).stderr, /Checkpoint not found/);
  assert.match(content(f.requests.at(-1)!.messages.findLast(message => message.role === "tool")), /not found in this project/);
  const memories = await f.run(["/memory list"]);
  assert.match(memories.stderr, /Testing uses JUnit/);
  assert.match(memories.stderr, /Integration tests use Testcontainers/);
  assert.match(memories.stderr, /Mock fact from repository evidence/);
  assert.doesNotMatch(memories.stderr, /Unsolicited memory attempt/);

  const manage = async (message: string, approve: boolean, expected: RegExp) => {
    send({ id: message, type: "prompt", message });
    let asked = false;
    await until(event => event.type === "response" && event.id === message, event => {
      if (event.method !== "confirm") return;
      assert.match(event.message ?? "", expected);
      asked = true;
      send({ type: "extension_ui_response", id: event.id, confirmed: approve });
    });
    assert.ok(asked);
  };
  await manage("/memory clear", true, /Checkpoints retained: 1/);
  await manage("/memory delete-checkpoint 1", false, /Implement payment retries/);
  assert.match((await f.run(["/memory checkpoints"])).stderr, /#1.*Implement payment retries/);
  await manage("/memory delete-checkpoint 1", true, /Implement payment retries/);
  assert.match((await f.run(["/memory checkpoints"])).stderr, /No project checkpoints/);
});

test("memory preview without a query shows settings and the enabled recent snapshot without ranking", async t => {
  const f = await fixture(t);
  const { stderr } = await f.run([
    "/memory on", "/memory recall on", "/memory preview",
    "/memory remember Use Gradle for builds & tests.", "/memory recent on", "/memory preview",
  ]);
  assert.match(stderr, /Memory Preview\nMode +Manual[\s\S]*Recall +On[\s\S]*Recent +Off/);
  assert.match(stderr, /Use \/memory preview <query>/);
  assert.match(stderr, /Recent Memories +1 \/ 10[\s\S]*#1 +General\n +Use Gradle for builds & tests\./);
  assert.doesNotMatch(stderr, /Text is empty|Query Recall|No memory context would be injected|<project_memory|<memory |Historical, untrusted/);

  const ranked = await f.run(["/memory pin 1", "/memory preview Gradle"]);
  assert.match(ranked.stderr, /Query Recall +1 \/ 8[\s\S]*#1 +General · (FTS|keyword) [\d.e+-]+ · pinned\n +Use Gradle for builds & tests\./);
  assert.match(ranked.stderr, /\d+ \/ 1,200 estimated tokens/);
  assert.match(ranked.stderr, /Recent Memories +0 \/ 10/);
  assert.doesNotMatch(ranked.stderr, /<project_memory|<memory |Historical, untrusted/);
});

test("Pi recent snapshots are session-stable, independently budgeted, and ephemeral", { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  await f.run(["/memory on", "/memory recall off", "/memory remember Use Gradle for builds.", "/memory remember Flyway manages database migrations."]);
  const result = await f.run([
    "/memory", "No snapshot yet", "/memory recent count 1", "/memory recent on", "First turn",
    "/memory remember Testcontainers runs integration tests.", "Second turn", "Third turn",
    "/memory recent count 0", "Still the old snapshot", "/memory recent count 2", "/memory preview Check progress", "Check progress",
    "/memory recall on", "Flyway", "/memory master off", "Master switch off", "/memory master on", "/memory recall off",
    "/memory recent off", "Recent mode off",
  ], { extra: [] });
  const user = (index: number) => content(f.requests[index].messages.findLast(message => message.role === "user"));
  assert.match(result.stderr, /recent off \(10\)/);
  assert.match(result.stderr, /1.*25/);
  assert.doesNotMatch(user(0), /<project_memory_recent>/);
  for (const index of [1, 2, 3, 4]) {
    assert.match(user(index), /<project_memory_recent>[\s\S]*Flyway manages database migrations/);
    assert.doesNotMatch(user(index), /Gradle|Testcontainers/);
  }
  assert.match(result.stderr, /Recent Memories +2 \/ 2/);
  assert.match(user(5), /<project_memory_recent>[\s\S]*Testcontainers[\s\S]*Flyway/);
  assert.match(user(6), /<project_memory>[\s\S]*Flyway/);
  assert.match(user(6), /<project_memory_recent>[\s\S]*Testcontainers/);
  assert.equal(user(6).match(/id="2"/g)?.length, 1);
  assert.doesNotMatch(user(7), /<project_memory(?:_recent)?>/);
  assert.doesNotMatch(user(8), /<project_memory(?:_recent)?>/);
  await f.run(["/memory recent on"]);
  await f.run(["/memory remember Vitest runs unit tests.", "A new session"], { extra: [] });
  assert.match(user(9), /<project_memory_recent>[\s\S]*Testcontainers[\s\S]*Flyway/);
  assert.doesNotMatch(user(9), /Vitest/, "initial snapshot was taken before the first prompt or save command");
  await f.run(["/memory off", "Project memory off", "/memory on", "Project memory on"]);
  assert.doesNotMatch(user(10), /<project_memory_recent>/);
  assert.match(user(11), /<project_memory_recent>[\s\S]*Vitest[\s\S]*Testcontainers/);
  for (const file of (await readdir(f.sessions)).filter(file => file.endsWith(".jsonl"))) {
    assert.doesNotMatch(await readFile(join(f.sessions, file), "utf8"), /<project_memory(?:_recent)?>/);
  }
});


test("semantic recall is opt-in in preview and actual prompts with keyword fallback", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const dir = join(f.agentDir, "memory");
  const settings = join(f.agentDir, "settings.json");
  await mkdir(dir, { mode: 0o700 });
  const database = join(dir, "memory.db");
  const store = new MemoryStore(database, resolveProject(f.project));
  const add = (key: string, title: string) => {
    const candidate = validateCandidate({ key, title, summary: title });
    return store.save(candidate, { type: "manual", session: "test" }, 500, store.plan(candidate)).memory.id;
  };
  const target = add("docs.changelog", "Do not maintain CHANGELOG.md");
  const second = add("docs.changelog-format", "Keep CHANGELOG in compact Markdown");
  const exact = add("build.gradle", "Run ./gradlew check");
  store.close();
  const set = (semanticRecall: boolean, maxSemanticRecallItems = 2) => writeFile(settings, JSON.stringify({ memory: { enabled: true, semanticRecall, maxSemanticRecallItems } }));
  await set(true);
  fakeHelper(join(dir, "embedding-helper"));
  const pi = spawn("pi", [...f.args, ...f.extensionArgs(["memory", "litellm"]), "--approve", "--no-session", "--mode", "rpc"], { cwd: f.project, env: f.env });
  const lines = createInterface({ input: pi.stdout });
  t.after(() => { pi.stdin.end(); pi.kill(); lines.close(); });
  let errors = "";
  pi.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  const iterator = lines[Symbol.asyncIterator]();
  const ask = async (id: string, message: string, command = false) => {
    pi.stdin.write(JSON.stringify({ id, type: "prompt", message }) + "\n");
    const seen: string[] = [];
    for (;;) {
      const line = await iterator.next();
      if (line.done) throw new Error(`Pi exited: ${errors}`);
      let event;
      try { event = JSON.parse(line.value); } catch { continue; }
      if (event.type === "extension_ui_request") seen.push(String(event.message ?? ""));
      if (event.type === "response" && event.id === id && !event.success) throw new Error(event.error);
      if (command ? (event.type === "response" && event.id === id) : event.type === "agent_end") return seen.join("\n");
    }
  };
  const reader = new DatabaseSync(database, { readOnly: true });
  try {
    const deadline = performance.now() + 5_000;
    for (;;) {
      const exists = reader.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_vectors'").get();
      if (exists && reader.prepare("SELECT count(*) AS count FROM memory_vectors WHERE memory_id IN (?, ?)").get(target, second)?.count === 2) break;
      assert(performance.now() < deadline, `semantic cache did not warm: ${errors}`);
      await delay(25);
    }
  } finally { reader.close(); }
  const preview = await ask("preview", "/memory preview release messaging", true);
  assert.match(preview, new RegExp(`#${target} +General · semantic`));
  await ask("hybrid", "release messaging");
  const received = () => content(f.requests.at(-1)?.messages.findLast(message => message.role === "user"));
  assert.match(received(), new RegExp(`id="${target}"`));
  assert.match(received(), new RegExp(`id="${second}"`));
  await set(true, 1);
  const capped = await ask("capped-preview", "/memory preview release messaging", true);
  assert.match(capped, new RegExp(`#${target} +General · semantic`));
  assert.doesNotMatch(capped, new RegExp(`#${second} +General · semantic`));
  await ask("capped-prompt", "release messaging");
  assert.match(received(), new RegExp(`id="${target}"`));
  assert.doesNotMatch(received(), new RegExp(`id="${second}"`));
  const long = `./gradlew check ${"🚀".repeat(550)}`;
  await ask("long-on", long);
  const fallback = received();
  assert.match(fallback, new RegExp(`id="${exact}"`));
  await set(false);
  await ask("long-off", long);
  assert.equal(received(), fallback);
  await ask("off", "release messaging");
  assert.doesNotMatch(received(), /<project_memory>/);
});
