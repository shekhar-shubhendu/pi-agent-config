import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

type Message = { role: string; content?: string | { text?: string }[] };
const textOf = (message: Message) => typeof message.content === 'string'
  ? message.content : message.content?.map(part => part.text ?? '').join('') ?? '';
const isMeter = (message: Message) => textOf(message).startsWith('[harness] turn');

test('FreeHand keeps meters in place across tool turns, prompts and resume without hiding the print answer', { timeout: 25_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-freehand-meter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const captured: Message[][] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { messages } = JSON.parse(raw) as { messages: Message[] };
    captured.push(messages);
    const callTool = captured.length === 1;
    const choice = callTool ? {
      index: 0,
      delta: { role: 'assistant', tool_calls: [{
        index: 0, id: 'call_list', type: 'function',
        function: { name: 'context', arguments: JSON.stringify({ action: 'list' }) },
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
  function run(sessionArgs: string[], ...prompts: string[]) {
    const pending = promisify(execFile)('pi', [
      '--agent-dir', dir, '-ne', ...extensions, '-ns', '-nbt', '--no-mcp', '--session-dir', sessionDir, ...sessionArgs,
      '--model', `${provider}/mock`, '-p', ...prompts,
    ], { cwd: dir, env: { ...process.env, MOCK_FREEHAND_KEY: 'test-key' }, timeout: 10_000 });
    pending.child.stdin?.end();
    return pending;
  }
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
});
