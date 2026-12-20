import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../extensions/lib/litellm-router.ts';

const config = { enabled: true, candidates: [{ id: 'a', description: 'cheap' }, { id: 'b', description: 'vision' }], fallback: 'a' };
const catalog = [{ id: 'a', input: ['text'] }, { id: 'b', input: ['text','image'] }];
const base = 'https://example.test/v1';
const task = { role: 'user', timestamp: 100, content: 'summarize this' } as const;
const answer = () => Response.json({answers:[{name:'route',type:'choice',choice:'b'}]});

test('fixed choice, bounded evidence and one call per task', async () => {
  let calls = 0;
  const router = createRouter(config, base, async (url, init) => {
    ++calls;
    assert.equal(String(url), base+'/decisions');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, 'decision-model');
    assert.equal(body.input, task.content);
    assert.deepEqual(body.questions[0].choices, config.candidates.map(({id,description})=>({value:id,description})));
    return answer();
  })!;
  const messages = [task];
  assert.equal((await router.pick(catalog, messages, 's')).id,'b');
  assert.equal((await router.pick(catalog, [...messages,{role:'toolResult',content:[{type:'text',text:'private'}]}], 's')).id,'b');
  assert.equal(calls,1);
  await router.pick(catalog,[{...task,timestamp:101}], 's');
  assert.equal(calls,2);
});

test('a learner call in the same session does not evict an active task', async () => {
  let calls = 0;
  const router = createRouter(config,base,async () => { calls++; return answer(); })!;
  await router.pick(catalog,[task],'s');
  await router.pick(catalog,[{...task, timestamp:101, content:'learn'}],'s');
  await router.pick(catalog,[task,{role:'toolResult',content:'done'}],'s');
  assert.equal(calls,2);
});

test('disable invalid config without affecting manual models', () => {
  for (const raw of [undefined, {}, {...config, enabled:false}, {...config, fallback:'bad'}, {...config, candidates:[]}, {...config, endpoint:'https://other.test/decisions'}]) {
    assert.equal(createRouter(raw,base),undefined);
  }
});

test('unavailable and text-only candidates cannot be picked for images', async () => {
  const router = createRouter(config,base,async () => { throw new Error('unexpected call'); })!;
  const image = [{...task,content:[{type:'image',data:'base64'}]}];
  assert.deepEqual(await router.pick(catalog,image),{id:'b',reason:'only eligible model'});
  await assert.rejects(router.pick([catalog[0]],image),/No eligible/);
});

test('overrides, bounded prompt, invalid choice and transport errors', async () => {
  for (const reply of [() => Response.json({answers:[{type:'choice',name:'route',choice:'unknown'}]}), () => new Response('',{status:500}), () => {throw new DOMException('timeout','TimeoutError');}]) {
    let sent:RequestInit | undefined, endpoint:string | undefined;
    const router = createRouter({...config,decisionModel:'custom',endpoint:'/alt'},base,async(url,init) => {sent=init;endpoint=String(url);return reply();})!;
    const picked = await router.pick(catalog,[{...task,content:'a'.repeat(5000)}], 's', 'token');
    assert.deepEqual(picked,{id:'a',reason:'fallback'});
    assert.equal(endpoint,'https://example.test/alt');
    const body = JSON.parse(String(sent?.body));
    assert.equal(body.model,'custom'); assert.equal(body.input.length,4096);
    assert.equal(new Headers(sent?.headers).get('Authorization'),'Bearer token');
    assert.equal(sent?.redirect,'error'); assert.ok(sent?.signal);
  }
});

test('cancellation is never a fallback; missing fallback is an error', async () => {
  const abort = new AbortController();
  const router = createRouter(config,base,async () => {abort.abort();throw abort.signal.reason;})!;
  await assert.rejects(router.pick(catalog,[task],'s',undefined,abort.signal),{name:'AbortError'});
  const noFallback = createRouter({...config,candidates:[...config.candidates,{id:'missing',description:'missing'}],fallback:'missing'},base,async()=>new Response('',{status:500}))!;
  await assert.rejects(noFallback.pick(catalog,[task]),/fallback is unavailable/);
});

test('a stalled decision times out and uses the eligible fallback', async () => {
  const router = createRouter(config,base,async (_url,init) => new Promise((_resolve,reject) => {
    // Keep the simulated socket alive until the actual request deadline.
    const timer = setTimeout(()=>reject(new Error('deadline not enforced')),10_000);
    init?.signal?.addEventListener('abort',()=>{ clearTimeout(timer); reject(init.signal!.reason); },{once:true});
  }))!;
  const start=Date.now();
  assert.deepEqual(await router.pick(catalog,[task]),{id:'a',reason:'fallback'});
  assert.ok(Date.now()-start<9500);
});
