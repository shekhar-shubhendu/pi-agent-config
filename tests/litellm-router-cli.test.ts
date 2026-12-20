import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { stripAnsi } from '../extensions/lib/status-ui.ts';
import { promisify } from 'node:util';

// Requires the Pi CLI on PATH. No live gateway, credentials or user extensions.
test('Pi registers auto, dispatches the full chat to the choice, and bypasses decisions for manual models', {timeout:20000}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'pi-router-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50}).catch(()=>{}));
  const requests = [];
  let assisted = false;
  const server = createServer(async (req,res) => {
    if (req.method !== 'POST') { res.writeHead(404); return res.end(); }
    let raw=''; for await (const chunk of req) raw+=chunk;
    const body = JSON.parse(raw); requests.push([req.url,body]);
    if (req.url === '/v1/decisions') {
      res.setHeader('Content-Type','application/json');
      return res.end(JSON.stringify({answers:[{name:'route',type:'choice',choice: assisted && body.input !== 'inspect context' ? 'b' : 'a'}]}));
    }
    res.setHeader('Content-Type','text/event-stream');
    const tool = assisted && body.tools?.length && !body.messages.some(m => m.role === 'tool');
    const sse = {id:'id',object:'chat.completion.chunk',created:1,model:body.model,choices:[tool ? {
      index:0, delta:{role:'assistant',tool_calls:[{index:0,id:'ctx',type:'function',function:{name:'context',arguments:'{"action":"list"}'}}]},finish_reason:'tool_calls',
    } : {index:0,delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]};
    res.end(`data: ${JSON.stringify(sse)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const baseUrl=`http://127.0.0.1:${server.address().port}/v1`, provider='router-test';
  const models=['a','b'].map(id=>({id,name:id,reasoning:false,input:['text'],cost:{input:1,output:1,cacheRead:0,cacheWrite:0},contextWindow:32768,maxTokens:4096}));
  const config={baseUrl,provider,apiKeyEnv:'MOCK_ROUTER_KEY',router:{enabled:true,candidates:models.map(m=>({id:m.id,description:m.name})),fallback:'b'}};
  const save=(file,data)=>writeFile(join(dir,file),JSON.stringify(data));
  await save('litellm.json',config); await save('litellm-models.json',{baseUrl,provider,models});
  const extension=fileURLToPath(new URL('../extensions/litellm.ts',import.meta.url));
  const run=(...args)=>{ const result=promisify(execFile)('pi',['--agent-dir',dir,'-ne','-e',extension,'-ns',...(assisted ? [] : ['-nt']),'--no-session',...args],{cwd:dir,env:{...process.env,MOCK_ROUTER_KEY:'test-key'},timeout:20000}); result.child.stdin.end(); return result; };
  assert.match((await run('--list-models',provider)).stdout,/\bauto\b/);
  for (const id of ['auto','b']) assert.match((await run('--model',`${provider}/${id}`,'-p','test request')).stdout,/ok/);
  assert.deepEqual(requests.map(([path,body])=>[path,body.model]),[['/v1/decisions','decision-model'],['/v1/chat/completions','a'],['/v1/chat/completions','b']]);
  assert.equal(requests[0][1].input,'test request');
  assert.ok(requests[1][1].messages.some(m=>m.role==='system'||m.role==='developer'));
  await save('litellm-models.json',{baseUrl,provider,models:[...models,{...models[0],id:'auto',name:'Gateway auto'}]});
  await run('--model',`${provider}/auto`,'-p','gateway auto');
  assert.deepEqual(requests.slice(3).map(([path,body])=>[path,body.model]),[['/v1/chat/completions','auto']]);
  await save('litellm-models.json',{baseUrl,provider,models});
  // Observe native footer calls through Pi's UI protocol (no terminal scraping).
  const extras=['freehand-like','gitleaks-guard'].flatMap(name=>['-e',fileURLToPath(new URL(`../extensions/${name}.ts`,import.meta.url))]);
  const rpc=spawn('pi',['--agent-dir',dir,'-ne','-e',extension,...extras,'-ns','--no-session','--mode','rpc','--model',`${provider}/auto`],{cwd:dir,env:{...process.env,MOCK_ROUTER_KEY:'test-key'}});
  t.after(()=>rpc.kill());
  const lines=createInterface({input:rpc.stdout})[Symbol.asyncIterator]();
  async function until(check) {
    for (;;) {
      const line=await lines.next(); assert.ok(!line.done,'Pi exited before the expected UI event');
      if(check(JSON.parse(line.value))) return;
    }
  }
  const plainStatus=e=>stripAnsi(String(e.statusText??'')).trim();
  const statuses=new Set();
  await until(e=>{if(e.method==='setStatus') statuses.add(plainStatus(e)); return ['● FreeHand on','● Gitleaks on','⇄ LiteLLM auto'].every(x=>statuses.has(x));});
  const send=msg=>rpc.stdin.write(JSON.stringify(msg)+'\n');
  for(const [cmd,status] of [['freehand','○ FreeHand off'],['gitleaks','○ Gitleaks off']]) {
    send({type:'prompt',message:`/${cmd} off`}); await until(e=>plainStatus(e)===status);
  }
  send({type:'prompt',message:'test footer route'}); await until(e=>plainStatus(e)==='⇄ LiteLLM auto → a');
  await until(e=>e.type==='agent_end');
  send({type:'set_model',provider,modelId:'b'}); await until(e=>plainStatus(e)==='● LiteLLM b');
  send({type:'set_model',provider,modelId:'auto'}); await until(e=>plainStatus(e)==='⇄ LiteLLM auto');
  // A digest between tool call and result must not replace the main task's route.
  assisted = true;
  const start = requests.length;
  await save('settings.json',{advisor:true});
  const advisor = fileURLToPath(new URL('../extensions/advisor.ts',import.meta.url));
  await run('-e',advisor,'-e',extras[1],'--model',`${provider}/auto`,'-p','inspect context');
  assert.deepEqual(requests.slice(start).map(([,body])=>body.model),
    ['decision-model','a','decision-model','b','a']);
  config.router.enabled=false; await save('litellm.json',config);
  assert.doesNotMatch((await run('--list-models',provider)).stdout,/\bauto\b/);
});
