import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {
  OTHER_LAUNCHER,
  buildWindowsLlamaArgs,
  localModelProfile,
  manageLocalModelService,
  readLoopbackLocalModelConfig,
  registerLocalModelBackend,
  validateWindowsLlamaArgs,
} from '../scripts/local-model-service.mjs';
import {manageQwenService,qwenReady} from '../scripts/qwen-service.mjs';
import {openModelIdle,qwenControl} from '../scripts/model-idle-host.mjs';

function windowsFixture(t,extraService={}){
  const dir=mkdtempSync(join(tmpdir(),'mira-local-model-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const exe=join(dir,'llama-server.exe');
  const model=join(dir,'model.gguf');
  const draftModel=join(dir,'draft.gguf');
  const mmproj=join(dir,'mmproj.gguf');
  const keyFile=join(dir,'api-key.txt');
  const stateFile=join(dir,'service.json');
  const config=join(dir,'host.json');
  writeFileSync(exe,'');
  writeFileSync(model,'');
  writeFileSync(draftModel,'');
  writeFileSync(mmproj,'');
  writeFileSync(keyFile,'synthetic-local-key\n');
  writeFileSync(config,JSON.stringify({
    grant:{provider:'local-openai',model:'Cyber-Frost-35B'},
    localMain:{baseUrl:'http://127.0.0.1:18020/v1',server:{servedModel:'cyber-frost-35b',apiKeyFile:keyFile}},
  }));
  const p={
    config,
    localModelService:{
      backend:'windows-llama',
      executable:exe,
      model,
      draftModel,
      mmproj,
      stateFile,
      args:['-ngl','99','-ot','per_layer_token_embd=CPU'],
      ...extraService,
    },
  };
  let alive=false,pidSeq=4200,clock=Date.UTC(2026,11,10,2,0,0),firewallBlocked=true,probeReady=false;
  const launches=[],stops=[];
  const deps={
    now:()=>clock,
    pause:async ms=>{clock+=ms;},
    probe:async()=>{if(!probeReady)throw Error('local-model-not-ready');},
    inspectProcess:async(pid,startedAt)=>alive&&pid===launches.at(-1)?.pid&&startedAt===launches.at(-1)?.startedAt,
    launchProcess:async req=>{
      const pid=++pidSeq,startedAt='2026-12-10T02:00:00.000Z';
      launches.push({...req,pid,startedAt});
      alive=true;
      probeReady=true;
      return {pid,startedAt};
    },
    stopProcess:async(pid,startedAt)=>{stops.push({pid,startedAt});alive=false;probeReady=false;},
    checkFirewall:async()=>firewallBlocked,
  };
  return {
    dir,p,exe,model,draftModel,mmproj,keyFile,stateFile,config,deps,launches,stops,
    setAlive:v=>{alive=v;},
    setProbeReady:v=>{probeReady=v;},
    setFirewall:v=>{firewallBlocked=v;},
    advanceClock:ms=>{clock+=ms;},
    readState:()=>JSON.parse(readFileSync(stateFile,'utf8')),
  };
}

test('localModelProfile accepts both localModelService and legacy qwenService, and rejects unknown backends',async t=>{
  const f=windowsFixture(t);
  assert.equal(localModelProfile({qwenService:{stateFile:'x'}}).stateFile,'x');
  assert.equal(localModelProfile({localModelService:{backend:'external'},qwenService:{stateFile:'x'}}).backend,'external');
  await assert.rejects(manageLocalModelService('status',{localModelService:{backend:'unknown-engine'}}),/unsupported-local-model-backend: unknown-engine/);
  await assert.rejects(manageQwenService('status',{qwenService:{backend:'unknown-engine'}}),/unsupported-local-model-backend/);
});

test('windows-llama validates paths, loopback host config, and rejects forbidden CLI overrides',async t=>{
  const f=windowsFixture(t);
  for(const bad of [['--host','0.0.0.0'],['-H','0.0.0.0'],['--port=8080'],['--api-key','leak'],['--api-key-file','x'],['--webui'],['-m','other.gguf'],['--alias','x']])
    assert.throws(()=>validateWindowsLlamaArgs(bad),/invalid-windows-llama-args/);

  await assert.rejects(manageLocalModelService('status',{config:f.config,localModelService:{...f.p.localModelService,executable:'llama-server.exe'}},f.deps),/invalid-local-model-profile/);
  writeFileSync(f.config,JSON.stringify({grant:{provider:'local-openai',model:'Cyber-Frost-35B'},localMain:{baseUrl:'http://0.0.0.0:18020/v1',server:{servedModel:'cyber-frost-35b',apiKeyFile:f.keyFile}}}));
  assert.throws(()=>readLoopbackLocalModelConfig(f.p),/unexpected-local-model/);
});

test('windows-llama manages native start, exact args/env, reuse, firewall check, early-exit detection, and clean stop',async t=>{
  const f=windowsFixture(t,{requireFirewallBlock:true});
  assert.deepEqual(await manageLocalModelService('status',f.p,f.deps),{state:'absent',backend:'windows-llama'});

  f.setFirewall(false);
  await assert.rejects(manageLocalModelService('start',f.p,f.deps),/防火牆尚未設定/);
  assert.equal(f.launches.length,0);

  f.setFirewall(true);
  const started=await manageLocalModelService('start',f.p,f.deps);
  assert.deepEqual(started,{state:'ready',reused:false,backend:'windows-llama',pid:4201});
  assert.equal(f.launches.length,1);
  assert.deepEqual(f.launches[0].args,buildWindowsLlamaArgs(f.p.localModelService,{port:18020,servedModel:'cyber-frost-35b'}));
  assert.deepEqual(f.launches[0].env,{LLAMA_API_KEY:'synthetic-local-key'});
  assert.equal(f.readState().phase,'ready');

  assert.deepEqual(await manageLocalModelService('status',f.p,f.deps),{state:'running',backend:'windows-llama',pid:4201});
  const reused=await manageLocalModelService('start',f.p,f.deps);
  assert.deepEqual(reused,{state:'ready',reused:true,backend:'windows-llama',pid:4201});
  assert.equal(f.launches.length,1);

  assert.deepEqual(await manageLocalModelService('stop',f.p,f.deps),{state:'stopped',backend:'windows-llama'});
  assert.deepEqual(f.stops,[{pid:4201,startedAt:'2026-12-10T02:00:00.000Z'}]);
  assert.equal(f.readState().phase,'closed');
  assert.deepEqual(await manageLocalModelService('status',f.p,f.deps),{state:'exited',backend:'windows-llama'});
  assert.deepEqual(await manageLocalModelService('stop',f.p,f.deps),{state:'not-owned',backend:'windows-llama'});

  f.setProbeReady(false);
  await assert.rejects(manageLocalModelService('start',f.p,{
    ...f.deps,
    launchProcess:async req=>{
      const pid=4999,startedAt='2026-12-10T02:05:00.000Z';
      f.launches.push({...req,pid,startedAt});
      f.setAlive(false);
      return {pid,startedAt};
    },
  }),/提前結束/);
});

test('windows-llama refuses to hijack an unowned loopback endpoint and qwenControl waits on it cleanly',async t=>{
  const f=windowsFixture(t);
  f.setProbeReady(true);
  await assert.rejects(manageLocalModelService('start',f.p,f.deps),new RegExp(OTHER_LAUNCHER));
  assert.equal(f.launches.length,0);

  let readyChecks=0;
  const ctl=qwenControl(f.p,(action,profile)=>manageLocalModelService(action,profile,f.deps),{
    probe:async()=>{readyChecks++;},
  });
  await ctl.start();
  assert.equal(readyChecks,1);
});

test('external backend reports readiness, never kills external process, and disables idle GPU shutdown',async t=>{
  const f=windowsFixture(t);
  const extProfile={config:f.config,localModelService:{backend:'external',stateFile:f.stateFile}};
  const profilePath=join(f.dir,'profile.json');
  writeFileSync(profilePath,JSON.stringify(extProfile));

  let up=false;
  const probe=async()=>{if(!up)throw Error('local-model-not-ready');};
  assert.deepEqual(await manageLocalModelService('status',extProfile,{probe}),{state:'offline',backend:'external'});
  await assert.rejects(manageLocalModelService('start',extProfile,{probe}),/尚未就緒/);
  up=true;
  assert.deepEqual(await manageLocalModelService('status',extProfile,{probe}),{state:'running',backend:'external'});
  assert.deepEqual(await manageLocalModelService('start',extProfile,{probe}),{state:'ready',reused:true,backend:'external'});
  assert.deepEqual(await manageLocalModelService('stop',extProfile,{probe}),{state:'not-owned',backend:'external'});

  const service={activeWorkCount:0,localWorkersRunning:0,localModelChanged(){},attachLocalModel(){return()=>{};}};
  assert.equal(openModelIdle(profilePath,f.config,service),undefined);

  const winProfilePath=join(f.dir,'win-profile.json');
  writeFileSync(winProfilePath,JSON.stringify(f.p));
  const idle=openModelIdle(winProfilePath,f.config,service);
  assert.ok(idle);
  idle.close();
});

test('custom backends register and readiness keeps the WSL endpoint and key requirements',async t=>{
  const f=windowsFixture(t);
  registerLocalModelBackend('mock-engine',async(action)=>({state:action==='start'?'ready':'running',backend:'mock-engine'}));
  assert.deepEqual(await manageLocalModelService('start',{config:f.config,localModelService:{backend:'mock-engine'}}),{state:'ready',backend:'mock-engine'});
  const server=createServer((req,res)=>{
    if(req.url==='/v1/models'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({data:[{id:'cyber-frost-35b'}]}));return;}
    res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const port=server.address().port;
  writeFileSync(f.config,JSON.stringify({
    grant:{provider:'local-openai',model:'Cyber-Frost-35B'},
    localMain:{baseUrl:`http://127.0.0.1:${port}/v1`,server:{servedModel:'cyber-frost-35b'}},
  }));
  await qwenReady({config:f.config,localModelService:{backend:'external'}});
  await assert.rejects(qwenControl({config:f.config,qwenService:{}}).ready(),{message:'unexpected-local-model'});
  await new Promise(resolve=>server.close(resolve));
  await assert.rejects(qwenReady({config:f.config,localModelService:{backend:'external'}}),/ECONNREFUSED|fetch failed|local-model-not-ready/);
});

test('windows-llama validates prewarmFiles and prewarms only on cold start before launch',async t=>{
  const f=windowsFixture(t);
  for(const bad of ['not-an-array',['relative-ple.gguf'],[123],['   ']])
    await assert.rejects(manageLocalModelService('status',{...f.p,localModelService:{...f.p.localModelService,prewarmFiles:bad}},f.deps),/invalid-local-model-profile/);

  const missingPle=join(f.dir,'missing-ple.gguf');
  await assert.rejects(manageLocalModelService('start',{...f.p,localModelService:{...f.p.localModelService,prewarmFiles:[missingPle]}},f.deps),/必要檔案不存在/);

  const pleFile=join(f.dir,'ple-shard.gguf');
  writeFileSync(pleFile,'engram-shard-bytes');
  const order=[];
  const deps={
    ...f.deps,
    prewarmFiles:async files=>{order.push({phase:'prewarm',files:[...files]});},
    launchProcess:async req=>{order.push({phase:'launch'});return f.deps.launchProcess(req);},
  };
  const profile={...f.p,localModelService:{...f.p.localModelService,prewarmFiles:[pleFile]}};
  await manageLocalModelService('start',profile,deps);
  assert.deepEqual(order,[{phase:'prewarm',files:[pleFile]},{phase:'launch'}]);

  await manageLocalModelService('start',profile,deps);
  assert.deepEqual(order,[{phase:'prewarm',files:[pleFile]},{phase:'launch'}]);
});

test('windows-llama prewarms a real PLE file before launch',async t=>{
  const f=windowsFixture(t);
  const pleFile=join(f.dir,'PLE shard.gguf');
  const contents='engram-shard-bytes';
  writeFileSync(pleFile,contents);
  f.p.localModelService.prewarmFiles=[pleFile];

  const result=await manageLocalModelService('start',f.p,f.deps);
  assert.equal(result.state,'ready');
  assert.equal(readFileSync(pleFile,'utf8'),contents);
  rmSync(pleFile);
});

test('external backend supports keyless openai-compatible server (Strata / Ollama / LM Studio)',async t=>{
  const f=windowsFixture(t);
  const server=createServer((req,res)=>{
    if(req.url==='/v1/models'){
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({data:[{id:'qwen4-35b-a3b:balanced'}]}));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const port=server.address().port;
  writeFileSync(f.config,JSON.stringify({
    grant:{provider:'local-openai',model:'local-main'},
    localMain:{baseUrl:`http://127.0.0.1:${port}/v1`,server:{kind:'openai-compatible',servedModel:'qwen4-35b-a3b:balanced'}},
  }));
  const profile={config:f.config,localModelService:{backend:'external'}};
  assert.equal(readLoopbackLocalModelConfig(profile,{requireApiKeyFile:false}).kind,'openai-compatible');
  assert.deepEqual(await manageLocalModelService('status',profile),{state:'running',backend:'external'});
  assert.deepEqual(await manageLocalModelService('start',profile),{state:'ready',reused:true,backend:'external'});
});
