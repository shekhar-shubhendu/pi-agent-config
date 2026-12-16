import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

interface Message { role: string; content?: string | { text?: string }[] }
interface Request { model: string; messages: Message[]; tools?: { function: { name: string } }[] }
const content = (message?: Message): string => typeof message?.content === "string" ? message.content : message?.content?.map(part => part.text ?? "").join("\n") ?? "";
const extension = (name: string) => fileURLToPath(new URL(`../extensions/${name}.ts`, import.meta.url));
const extracted = [{ key: "tests.integration", category: "convention", content: "Integration tests use Testcontainers." }];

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
    const learning = messages.some(message => /extract durable project knowledge/.test(content(message)));
    const toolName = user.includes("call context") ? "context" : "memory";
    const callTool = !learning && !messages.slice(messages.findLastIndex(message => message.role === "user") + 1).some(message => message.role === "tool") &&
      (user.includes("tool request") || user.includes("call context")) && tools?.some(tool => tool.function?.name === toolName);
    const choice = callTool ? {
      index: 0,
      delta: { role: "assistant", tool_calls: [{
        index: 0, id: "call_memory_test", type: "function",
        function: { name: toolName, arguments: JSON.stringify(toolName === "context" ? { action: "list" } :
          user.includes("disabled") ? { action: "recall", query: "Gradle" } :
            { action: "remember", content: user.includes("approve") ? "Testing uses JUnit." : "Unsolicited memory attempt." }) },
      }] },
      finish_reason: "tool_calls",
    } : {
      index: 0, delta: { role: "assistant", content: learning ? JSON.stringify(extracted) : "Mock response." }, finish_reason: "stop",
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "mem", object: "chat.completion.chunk", created: 0, model, choices: [choice] })}\n\ndata: [DONE]\n\n`);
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
  const sessionFiles = (await readdir(f.sessions)).filter(file => file.endsWith(".jsonl"));
  assert.ok(sessionFiles.length > 0, "expected a saved Pi session to check for injected memory");
  for (const file of sessionFiles) {
    assert.doesNotMatch(await readFile(join(f.sessions, file), "utf8"), /<project_memory>/);
  }
  const localOff = await independent("/memory off", "/memory global on", "/memory list");
  assert.match(localOff.stderr, /Memory is disabled/, "global on must preserve the project opt-out");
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
  const preview = await f.run(["A tool request from routine work", "/memory learn tests", "/memory list"]);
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

test("native RPC dialogs authorize just the requested operation; extension-originated runs cannot prompt for writes", { timeout: 18_000 }, async (t) => {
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
  const memories = await f.run(["/memory list"]);
  assert.match(memories.stderr, /Testing uses JUnit/);
  assert.match(memories.stderr, /Integration tests use Testcontainers/);
  assert.doesNotMatch(memories.stderr, /Unsolicited memory attempt/);
});
