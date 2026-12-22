import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
    const bootstrapping = messages.some(message => /bounded snapshot of the current working tree/.test(content(message)));
    const learning = messages.some(message => /a short handoff from completed Pi turns/.test(content(message)));
    if (!learning && user.includes("Queue the other turn")) await delay(350);
    let answer = user.includes("Internal continuation marker") ? "Background-only completion text." : "Mock response.";
    if (bootstrapping) {
      const files = JSON.parse(user).files as { path: string }[];
      answer = JSON.stringify([{ key: "bootstrap.evidence", category: "convention", content: "Build with the project wrapper.", evidence: files[0]?.path }]);
    }
    if (learning) {
      const { turns } = JSON.parse(user) as { turns: { evidence: string; messages: { text: string }[] }[] };
      const observations = turns.flatMap(turn => {
        const found = turn.messages.map(m => /Implement (retry|timeout|fallback) handling/.exec(m.text)?.[1]).find(Boolean);
        return found ? [{ key: `behavior.${found}`, category: "decision", content: `Prefer bounded ${found} handling.`, evidence: turn.evidence }] : [];
      });
      answer = JSON.stringify({ observations, handoff: observations.length ? "Previous work added handling; run the integration checks next." : null });
    }
    const afterUser = messages.slice(messages.findLastIndex(message => message.role === "user") + 1);
    const results = afterUser.filter(message => message.role === "tool");
    const lookup = /What approach did we settle on for the publication footer|Internal continuation marker/.test(user);
    const found = /#(\d+)/.exec(content(results.at(-1)));
    const memoryArgs = lookup
      ? (results.length === 0 ? { action: "search", query: "release annotations" } : results.length === 1 && found ? { action: "get", ids: [Number(found[1])] } : undefined)
      : results.length === 0 && user.includes("tool request")
        ? { action: "remember", content: "Testing uses JUnit." }
        : undefined;
    const callTool = !bootstrapping && !learning && memoryArgs && tools?.some(tool => tool.function?.name === "memory");
    const choice = callTool ? {
      index: 0,
      delta: { role: "assistant", tool_calls: [{
        index: 0, id: `call_memory_test_${results.length}`, type: "function",
        function: { name: "memory", arguments: JSON.stringify(memoryArgs) },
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

test("trusted opt-in enables model recall, but a private first prompt defers it", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ memory: { enabled: true } }));
  const db = new MemoryStore(join(f.agentDir, "memory", "memory.db"), resolveProject(f.project));
  t.after(() => db.close());
  const note = validateCandidate({ content: "Gradle builds all modules.", key: "build.gradle" });
  db.save(note, { type: "manual", session: "old" }, 20, db.plan(note));
  await f.run(["How do we use Gradle?"]);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /Gradle builds all modules/);
  await f.run(["/memory on", "/memory private", "Private Gradle question", "Public Gradle question"]);
  const privatePrompt = f.requests.find(r => r.messages.some(m => content(m).includes("Private Gradle question")));
  assert.ok(privatePrompt);
  assert.doesNotMatch(JSON.stringify(privatePrompt), /Gradle builds all modules/);
  const publicPrompt = f.requests.find(r => r.messages.some(m => content(m).includes("Public Gradle question")));
  assert.ok(publicPrompt);
  assert.match(JSON.stringify(publicPrompt), /Gradle builds all modules/);
});

function openRpc(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, extra: string[] = []) {
  const child = spawn("pi", [...f.args, ...f.extensionArgs(["memory", "litellm"]), "--approve", "--mode", "rpc", ...extra], { cwd: f.project, env: f.env });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { child.stdin.end(); child.kill(); lines.close(); });
  const iter = lines[Symbol.asyncIterator]();
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  const send = (payload: object) => child.stdin.write(JSON.stringify(payload) + "\n");
  let seq = 0;
  type Event = { type: string; method?: string; title?: string; message?: string; id: string; options?: string[]; success?: boolean; error?: string };
  async function ask(message: string, respond: (event: Event) => object = () => ({ cancelled: true })) {
    const id = String(++seq);
    const seen: Event[] = [];
    send({ id, type: "prompt", message });
    for (;;) {
      const line = await iter.next();
      if (line.done) throw new Error(`Pi exited: ${errors}`);
      let event: Event;
      try { event = JSON.parse(line.value); } catch { continue; }
      if (event.type === "extension_ui_request") {
        seen.push(event);
        if (["confirm", "select", "input", "editor"].includes(event.method ?? "")) send({ type: "extension_ui_response", id: event.id, ...respond(event) });
      }
      if (event.type === "response" && event.id === id) {
        if (!event.success) throw new Error(event.error);
        if (message.startsWith("/")) return seen;
      }
      if (event.type === "agent_settled" && !message.startsWith("/")) return seen;
    }
  }
  const close = async () => {
    if (child.exitCode !== null) return;
    await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.stdin.end(); });
  };
  const queue = (message: string) => send({ id: `queue-${++seq}`, type: "prompt", message, streamingBehavior: "followUp" });
  return { ask, close, queue };
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 160; i++) {
    if (check()) return;
    await delay(50);
  }
  assert.fail("Timed out waiting for background memory");
}

async function workingTree(f: Awaited<ReturnType<typeof fixture>>) {
  await writeFile(join(f.project, "README.md"), "Example app; build with the wrapper.\n");
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: f.project });
  await git("init");
  await git("add", "README.md");
  await writeFile(join(f.project, "README.md"), "Current working-tree instructions.\nExample app; build with the wrapper.\n");
  await mkdir(join(f.project, "src"), { recursive: true });
  await writeFile(join(f.project, "src", "Untracked.java"), "// Representative untracked extension point\nclass Untracked {}\n");
}

test("native Pi bootstraps uncommitted code, learns adjacent turns, and later calls search and get on its own", { timeout: 25_000 }, async t => {
  const f = await fixture(t);
  await workingTree(f);
  await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ memory: { recentCount: 1 } }));
  const store = new MemoryStore(join(f.agentDir, "memory", "memory.db"), resolveProject(f.project));
  t.after(() => store.close());
  const old = validateCandidate({ key: "release.annotations", content: "Use the release annotations marker SKY-311." });
  store.save(old, { type: "manual", session: "old" }, 20, store.plan(old));
  const first = openRpc(t, f, ["-e", extension("freehand-like")]);
  await first.ask("/memory on");
  await first.ask("Implement retry handling");
  await first.ask("Implement timeout handling");
  await waitFor(() => store.search("bounded").length === 2 && !!store.automationStatus().bootstrappedAt);
  const bootstrap = f.requests.filter(r => r.messages.some(m => content(m).includes("bounded snapshot of the current working tree")));
  assert.equal(bootstrap.length, 1);
  assert.match(JSON.stringify(bootstrap), /Current working-tree instructions/);
  assert.match(JSON.stringify(bootstrap), /Representative untracked extension point/);
  await first.close();

  const second = openRpc(t, f, ["-e", extension("freehand-like")]);
  await second.ask("/memory private");
  const before = f.requests.length;
  await second.ask("What approach did we settle on for the publication footer? Private turn marker");
  assert.doesNotMatch(JSON.stringify(f.requests.slice(before)), /Previous work:|SKY-311/);
  assert.ok(f.requests.slice(before).some(r => r.messages.some(m => content(m).includes("unavailable for this private turn"))));
  const publicStart = f.requests.length;
  await second.ask("What approach did we settle on for the publication footer?");
  const later = f.requests.slice(publicStart).filter(r => r.messages.some(m => m.role === "user" && content(m).includes("publication footer")));
  assert.match(JSON.stringify(later[0]), /Previous work:.*run the integration checks next/);
  assert.doesNotMatch(JSON.stringify(later[0]), /SKY-311/);
  assert.match(JSON.stringify(later.at(-1)), /Historical project reference only;.*SKY-311/);
  await waitFor(() => f.requests.some(r => r.messages.some(m => content(m).includes("a short handoff from completed Pi turns")) &&
    r.messages.some(m => m.role === "user" && content(m).includes("publication footer"))));
  const learner = f.requests.filter(r => r.messages.some(m => content(m).includes("a short handoff from completed Pi turns")));
  assert.doesNotMatch(JSON.stringify(learner), /Private turn marker|SKY-311|freehand-meter|cache read:/i);
  assert.equal(f.requests.filter(r => r.messages.some(m => content(m).includes("bounded snapshot of the current working tree"))).length, 1);
  await second.close();
});

test("a follow-up submitted before settlement learns both persisted user turns", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const store = new MemoryStore(join(f.agentDir, "memory", "memory.db"), resolveProject(f.project));
  t.after(() => store.close());
  const pi = openRpc(t, f);
  await pi.ask("/memory on");
  const active = pi.ask("Implement retry handling. Queue the other turn.");
  await waitFor(() => f.requests.some(r => r.messages.some(m => content(m).includes("Queue the other turn"))));
  pi.queue("Implement timeout handling");
  await active;
  await waitFor(() => store.search("bounded").length === 2);
  assert.equal(new Set(store.list().map(row => row.sourceMessage)).size, 2);
  await pi.close();
});

test("all-mode queued follow-ups retain each persisted request in one model response", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ followUpMode: "all" }));
  const store = new MemoryStore(join(f.agentDir, "memory", "memory.db"), resolveProject(f.project));
  t.after(() => store.close());
  const pi = openRpc(t, f);
  await pi.ask("/memory on");
  const active = pi.ask("Implement retry handling. Queue the other turn.");
  await waitFor(() => f.requests.some(r => r.messages.some(m => content(m).includes("Queue the other turn"))));
  pi.queue("Implement timeout handling");
  pi.queue("Implement fallback handling");
  await active;
  const conversation = f.requests.filter(r => r.messages.some(m => m.role === "system" && content(m).includes("You are a coding assistant")));
  assert.equal(conversation.length, 2, "Pi delivered both follow-ups before its second model request");
  await waitFor(() => store.search("bounded").length === 3);
  assert.equal(new Set(store.list().map(row => row.sourceMessage)).size, 3);
  await pi.close();
});

test("menu inspects and pins a search match; writes from the model still require a separate confirmation", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pi = openRpc(t, f);
  await pi.ask("/memory on");
  const refused = await pi.ask("Normal tool request");
  assert.equal(refused.filter(e => e.method === "confirm").length, 1);
  const approved = await pi.ask("Please remember this; approve tool request", () => ({ confirmed: true }));
  assert.equal(approved.filter(e => e.method === "confirm").length, 1);
  const actions = ["Search", "JUnit", /^#\d+.*JUnit/, "Pin"];
  const seen = await pi.ask("/memory", e => {
    const next = actions.shift();
    if (e.method === "input") return { value: next };
    return { value: typeof next === "string" ? next : e.options?.find(option => next?.test(option)) };
  });
  assert.equal(actions.length, 0);
  assert.ok(seen.some(e => e.message?.includes("Pinned #")));
  const retired = await pi.ask("/memory bootstrap-deep");
  assert.ok(retired.some(e => e.message?.includes("Use /memory for the menu")));
  await pi.close();
  const print = await f.run(["/memory search JUnit", "/memory off", "tool request"]);
  assert.match(print.stderr, /Testing uses JUnit/);
  assert.match(content(f.requests.at(-1)?.messages.findLast(m => m.role === "tool")), /paused/);
  const untrusted = await f.run(["/memory on"], { approve: false });
  assert.match(untrusted.stderr, /untrusted|trust/i);
});

test("optional local semantic recall adds model context without replacing keyword recall", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const dir = join(f.agentDir, "memory");
  const settings = join(f.agentDir, "settings.json");
  const store = new MemoryStore(join(dir, "memory.db"), resolveProject(f.project));
  t.after(() => store.close());
  const add = (title: string) => {
    const note = validateCandidate({ title, summary: title });
    return store.save(note, { type: "manual", session: "test" }, null, store.plan(note)).memory.id;
  };
  const semantic = add("Do not maintain CHANGELOG.md");
  const keyword = add("Run ./gradlew check");
  store.setAutomation(true);
  const enabled = (semanticRecall: boolean) => writeFile(settings, JSON.stringify({ memory: { semanticRecall, recentCount: 1 } }));
  await enabled(true);
  fakeHelper(join(dir, "embedding-helper"));
  const pi = openRpc(t, f);
  const latest = () => content(f.requests.findLast(r => r.messages.some(m => m.role === "user" && content(m).includes("release messaging")))?.messages.findLast(m => m.role === "user"));
  // The helper builds its cache asynchronously. Poll ordinary recall, not an internal indexing hook.
  for (let i = 0; i < 10; i++) {
    await pi.ask("release messaging via ./gradlew check");
    if (latest().includes(`id="${semantic}"`)) break;
    await delay(50);
  }
  assert.match(latest(), new RegExp(`id="${semantic}"`));
  assert.match(latest(), new RegExp(`id="${keyword}"`));
  await enabled(false);
  await pi.ask("release messaging via ./gradlew check");
  assert.doesNotMatch(latest(), new RegExp(`id="${semantic}"`));
  assert.match(latest(), new RegExp(`id="${keyword}"`));
  await pi.close();
});

test("a trusted child cannot authorize parent working-tree bootstrap", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await workingTree(f);
  const child = join(f.project, "src");
  const response = await f.run(["/memory on", "Check this subdirectory"], { cwd: child });
  assert.match(response.stderr, /worktree root/i);
  const store = new MemoryStore(join(f.agentDir, "memory", "memory.db"), resolveProject(f.project));
  t.after(() => store.close());
  assert.equal(store.automationEnabled(), false);
  assert.ok(!f.requests.some(r => r.messages.some(m => content(m).includes("bounded snapshot of the current working tree"))));
});

test("Pi custom continuations cannot read Memory or contribute automatic evidence", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const custom = join(f.dir, "continuation.ts");
  await writeFile(custom, `export default pi => {
    let mode;
    pi.on('input', event => {
      if (event.text.includes('while running marker')) mode = 'during';
      if (event.text.includes('private continuation marker')) mode = 'after';
    });
    const send = () => {
      mode = undefined;
      pi.sendMessage({ customType: 'test', content: 'Internal continuation marker: use the memory tool.', display: false }, { triggerTurn: true, deliverAs: 'followUp' });
    };
    pi.on('turn_end', () => { if (mode === 'during') send(); });
    pi.on('agent_settled', () => { if (mode === 'after') send(); });
  };\n`);
  const store = new MemoryStore(join(f.agentDir, "memory", "memory.db"), resolveProject(f.project));
  t.after(() => store.close());
  const note = validateCandidate({ key: "release.annotations", content: "Keep the release annotations reference SECRET-TEST-473." });
  store.save(note, { type: "manual", session: "old" }, 20, store.plan(note));
  const pi = openRpc(t, f, ["-e", custom]);
  await pi.ask("/memory on");
  await pi.ask("Implement retry handling while running marker");
  await waitFor(() => store.search("bounded").length === 1);
  await pi.ask("/memory private");
  const start = f.requests.length;
  await pi.ask("private continuation marker");
  const denied = (request: Request) => request.messages.some(m => m.role === "tool" && /requires a current user-originated run/.test(content(m)));
  await waitFor(() => f.requests.slice(start).some(denied));
  assert.ok(f.requests.slice(0, start).some(denied));
  const learner = f.requests.filter(r => r.messages.some(m => content(m).includes("a short handoff from completed Pi turns")));
  assert.doesNotMatch(JSON.stringify(learner), /Background-only completion text|Internal continuation marker|private continuation marker/);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(start)), /SECRET-TEST-473/);
  await pi.close();
});
