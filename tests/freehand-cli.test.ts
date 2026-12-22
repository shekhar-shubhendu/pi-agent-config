import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

type Message = { role: string; content?: string | { text?: string }[]; tool_calls?: { id: string }[]; tool_call_id?: string };
const textOf = (message: Message) => typeof message.content === 'string'
  ? message.content : message.content?.map(part => part.text ?? '').join('') ?? '';
const isMeter = (message: Message) => textOf(message).startsWith('[harness] turn');

async function fixture(t: TestContext, calls: ReadonlyMap<number, object>) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-freehand-meter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const captured: Message[][] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { messages } = JSON.parse(raw) as { messages: Message[] };
    captured.push(messages);
    const args = calls.get(captured.length);
    const choice = args ? {
      index: 0,
      delta: { role: 'assistant', tool_calls: [{
        index: 0, id: `call_context_${captured.length}`, type: 'function',
        function: { name: 'context', arguments: JSON.stringify(args) },
      }] },
      finish_reason: 'tool_calls',
    } : {
      index: 0, delta: { role: 'assistant', content: `answer ${captured.length}` }, finish_reason: 'stop',
    };
    const chunks = [
      { choices: [choice] },
      { choices: [], usage: { prompt_tokens: 2000, completion_tokens: 40, total_tokens: 2040,
        prompt_tokens_details: { cached_tokens: 1500, cache_write_tokens: 100 } } },
    ];
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(chunks.map(chunk => `data: ${JSON.stringify({ id: 'test', model: 'mock', ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const provider = 'freehand-test';
  const model = { id: 'mock', name: 'mock', reasoning: false, input: ['text'],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 4096 };
  await writeFile(join(dir, 'litellm.json'), JSON.stringify({ baseUrl, provider, apiKeyEnv: 'MOCK_FREEHAND_KEY' }));
  await writeFile(join(dir, 'litellm-models.json'), JSON.stringify({ baseUrl, provider, models: [model] }));
  const extensions = ['litellm', 'freehand-like'].flatMap(name => [
    '-e', fileURLToPath(new URL(`../extensions/${name}.ts`, import.meta.url)),
  ]);
  const sessionDir = join(dir, 'sessions');
  await mkdir(sessionDir);
  const cliArgs = [
    '--agent-dir', dir, '-ne', ...extensions, '-ns', '-nbt', '--no-mcp', '--session-dir', sessionDir,
    '--model', `${provider}/mock`,
  ];
  const options = { cwd: dir, env: { ...process.env, MOCK_FREEHAND_KEY: 'test-key' }, timeout: 10_000 };
  function run(sessionArgs: string[], ...prompts: string[]) {
    const pending = promisify(execFile)('pi', [...cliArgs, ...sessionArgs, '-p', ...prompts], options);
    pending.child.stdin?.end();
    return pending;
  }
  return { captured, run, sessionDir, cliArgs, options };
}

test('FreeHand keeps meters in place across tool turns, prompts and resume without hiding the print answer', { timeout: 25_000 }, async (t) => {
  const { captured, run, sessionDir, cliArgs, options } = await fixture(t, new Map([[1, { action: 'list' }]]));
  assert.equal((await run([], 'first prompt', 'second prompt')).stdout.trim(), 'answer 3');
  const sessions = (await readdir(sessionDir)).filter(file => file.endsWith('.jsonl'));
  assert.equal(sessions.length, 1, 'expected a persisted session');
  assert.equal((await run(['--session', join(sessionDir, sessions[0])], 'after resume')).stdout.trim(), 'answer 4');
  assert.equal(captured.length, 4);
  assert.equal(captured[0].filter(isMeter).length, 0);
  const toolResult = captured[1].at(-2);
  assert.ok(toolResult && toolResult.role === 'tool');
  assert.match(textOf(toolResult), /entries/);
  const meter = captured[1].at(-1);
  assert.ok(meter && isMeter(meter));
  assert.deepEqual(captured[2].slice(0, captured[1].length), captured[1]);
  assert.deepEqual(captured[3].slice(0, captured[2].length), captured[2]);
  assert.equal(captured[3].filter(isMeter).length, 3);
  assert.match(textOf(meter), /in 2k \(cache read 1\.5k, write 100\) out 40/);

  const rpc = spawn('pi', [...cliArgs, '--no-session', '--mode', 'rpc'], options);
  const lines = createInterface({ input: rpc.stdout });
  t.after(() => { lines.close(); rpc.kill(); });
  const events = lines[Symbol.asyncIterator]();
  function prompt(message: string) { rpc.stdin.write(JSON.stringify({ type: 'prompt', message }) + '\n'); }
  async function until(type: string): Promise<{ message?: string }> {
    for (;;) {
      const next = await events.next();
      assert.equal(next.done, false, `Pi ended before ${type}`);
      const event = JSON.parse(next.value);
      if (event.type === type && (type !== 'extension_ui_request' ||
          (event.method === 'notify' && event.message?.includes('Token usage')))) return event;
    }
  }
  prompt('/tokens');
  assert.match((await until('extension_ui_request')).message ?? '', /No completed request with usage yet/);
  assert.equal(captured.length, 4, 'the report must not send a model request');
  prompt('measure this request');
  await until('agent_end');
  prompt('/tokens');
  const report = (await until('extension_ui_request')).message ?? '';
  assert.match(report, /Last request +2,000 +40 +2,040/);
  assert.match(report, /Base system prompt +[0-9,]+ +[1-9][0-9,]*/);
  assert.match(report, /Latest user text +5 +20/);
  assert.match(report, /Tool definitions +[0-9,]+ +[1-9][0-9,]*/);
  assert.equal(captured.length, 5);
  assert.ok(captured[4].every(message => !textOf(message).includes('/tokens')));
});

test('FreeHand shortens tool results and removes complete exchanges without breaking tool history', { timeout: 25_000 }, async (t) => {
  const calls = new Map<number, object>([[1, { action: 'list' }]]);
  const { captured, run, sessionDir, cliArgs, options } = await fixture(t, calls);
  await run([], 'run a tool');
  const [session] = (await readdir(sessionDir)).filter(file => file.endsWith('.jsonl'));
  const sessionPath = join(sessionDir, session);
  const entries = (await readFile(sessionPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const [call, answer] = entries.filter(entry => entry.message?.role === 'assistant');
  const result = entries.find(entry => entry.message?.role === 'toolResult');
  assert.ok(call && answer && result);
  const originalResult = textOf(result.message);
  const toolId = 'call_context_1';
  const callMessage = (messages: Message[]) => messages.find(message => message.tool_calls?.some(c => c.id === toolId));
  const resultMessage = (messages: Message[]) => messages.findLast(message => message.role === 'tool' && message.tool_call_id === toolId);
  const lastTool = (messages: Message[]) => messages.findLast(message => message.role === 'tool');
  const resumed = ['--session', sessionPath];

  calls.set(3, { action: 'edit', entries: [{ id: result.id, replacement: 'short [omitted]' }] });
  await run(resumed, 'shorten the result');
  assert.match(textOf(lastTool(captured[3]) ?? { role: '' }), /Queued 1 context edit/);

  calls.set(5, { action: 'edit', entries: [{ id: call.id, replacement: null }] });
  await run(resumed, 'remove only the call');
  assert.equal(textOf(resultMessage(captured[4]) ?? { role: '' }), 'short [omitted]');
  assert.ok(callMessage(captured[4]));
  const rejection = lastTool(captured[5]);
  assert.ok(rejection);
  assert.match(textOf(rejection), /No edits queued/);
  assert.ok(textOf(rejection).includes(result.id));

  calls.set(7, { action: 'summarize', ids: [call.id] });
  await run(resumed, 'summarize the tool call');
  const summarizeRejection = lastTool(captured[7]);
  assert.ok(summarizeRejection);
  assert.match(textOf(summarizeRejection), /No edits queued/);
  assert.ok(textOf(summarizeRejection).includes(call.id));
  assert.ok(callMessage(captured[7]), 'partial edits must not change history');
  assert.equal(textOf(resultMessage(captured[7]) ?? { role: '' }), 'short [omitted]');

  calls.set(9, { action: 'edit', entries: [
    { id: call.id, replacement: null },
    { id: result.id, replacement: null },
  ] });
  await run(resumed, 'remove the complete exchange');
  assert.match(textOf(lastTool(captured[9]) ?? { role: '' }), /Queued 2 context edit/);
  await run(resumed, 'after removal');
  assert.ok(!callMessage(captured[10]));
  assert.ok(!resultMessage(captured[10]));
  assert.ok(!captured[10].some(message => textOf(message).includes('short [omitted]')));

  calls.set(12, { action: 'edit', entries: [{ id: result.id, replacement: 'resurrected' }] });
  await run(resumed, 'try to resurrect the removed result');
  const resurrectionRejection = lastTool(captured[12]);
  assert.ok(resurrectionRejection);
  assert.match(textOf(resurrectionRejection), /No edits queued/);
  assert.ok(textOf(resurrectionRejection).includes(result.id));
  assert.ok(!callMessage(captured[12]));

  const rpc = spawn('pi', [...cliArgs.filter(argument => argument !== '-ns'), '--session', sessionPath, '--mode', 'rpc'], options);
  const lines = createInterface({ input: rpc.stdout });
  t.after(() => { lines.close(); rpc.kill(); });
  const events = lines[Symbol.asyncIterator]();
  const send = (message: string) => rpc.stdin.write(JSON.stringify({ type: 'prompt', message }) + '\n');
  async function until(type: string, method?: string): Promise<{ message?: string }> {
    for (;;) {
      const next = await events.next();
      assert.equal(next.done, false, `Pi ended before ${type}`);
      const event = JSON.parse(next.value);
      if (event.type === type && (method === undefined || event.method === method)) return event;
    }
  }
  send('/freehand undo');
  const notice = await until('extension_ui_request', 'notify');
  assert.match(notice.message ?? '', /Queued a restore/);
  send('apply the undo');
  await until('agent_end');
  const closed = new Promise<void>(resolve => rpc.once('close', resolve));
  rpc.stdin.end();
  await closed;

  await run(resumed, 'verify the restored exchange');
  assert.ok(callMessage(captured[14]));
  assert.equal(textOf(resultMessage(captured[14]) ?? { role: '' }), originalResult);
});
