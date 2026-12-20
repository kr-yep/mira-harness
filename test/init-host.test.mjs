import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,existsSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve,sep,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {initializeHost} from '../scripts/init-host.mjs';
import {diagnoseHost} from '../scripts/doctor.mjs';
import {openServiceHost} from '../scripts/service.mjs';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mira-install-'));
  t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-install-'));rmSync(root,{recursive:true,force:true});});
  const directory=join(root,'owner');
  const args=['--directory',directory,'--provider','local-openai','--model','Qwen3.8-27B','--thinking','none',
    '--max-calls','7','--expires-at',new Date(Date.now()+3600000).toISOString(),
    '--base-url','http://127.0.0.1:19999/v1','--context-window','32768','--max-tokens','4096'];
  return {directory,args};
}
test('independent setup uses real loader/doctor without starting inference, credentials, or state',async t=>{
  const f=fixture(t),result=initializeHost(f.args),config=JSON.parse(readFileSync(result.config));
  assert.equal(result.inferenceCalls,0);assert.equal(result.servicesStarted,0);
  assert.equal(config.grant.maxCalls,7);assert.equal(config.workerGrant,undefined);assert.equal(config.workspace,undefined);
  const access=JSON.parse(readFileSync(result.accessFile));assert.equal(Buffer.from(access.code,'base64url').length,32);
  const checked=await diagnoseHost(result.config);assert.equal(checked.state,'configuration-inspected',JSON.stringify(checked));
  assert.equal(checked.loginChecked,false);assert.equal(existsSync(join(f.directory,'state')),false);
  const bytes=readFileSync(result.config);assert.throws(()=>initializeHost(f.args),/already-exists/);
  assert.deepEqual(readFileSync(result.config),bytes);
});
test('independent owners receive different identifiers and access codes',t=>{
  const a=initializeHost(fixture(t).args),b=initializeHost(fixture(t).args);
  assert.notEqual(JSON.parse(readFileSync(a.config)).workId,JSON.parse(readFileSync(b.config)).workId);
  assert.notEqual(JSON.parse(readFileSync(a.accessFile)).code,JSON.parse(readFileSync(b.accessFile)).code);
});
test('Edge profile uses its own inbox, Rust answers without a model or an extra grant',async t=>{
  const f=fixture(t),result=initializeHost([...f.args,'--edge']);
  const config=JSON.parse(readFileSync(result.config));
  assert.equal(config.localWorkerGrant,undefined);
  assert.equal(config.agentRoutes,undefined);
  assert.deepEqual(config.workspace.writablePaths,['documents/notes.md']);
  assert.deepEqual(config.workspace.filePolicy.writableRoots,[]);
  writeFileSync(join(f.directory,'workspace','inbox','sample.txt'),'a 12\nb 37\nc 10');
  const engine=new URL('../target/release/'+(process.platform==='win32'?'mira-edge.exe':'mira-edge'),import.meta.url);
  if(!existsSync(engine))return t.skip('build mira-edge in release mode to exercise the Rust path');
  for(const key of ['MIRA_EDGE','MIRA_EDGE_FLOW']){
    const prev=process.env[key];process.env[key]='1';
    t.after(()=>{if(prev===undefined)delete process.env[key];else process.env[key]=prev;});
  }
  const {service,conversationId,workId}=await openServiceHost(result.config);
  try{
    const task=await service.submit(conversationId,'query',workId,'/find inbox/sample.txt 37');
    await service.waitForIdle();
    const row=service.inbox.get(task.id);
    assert.equal(row.state,'answered',JSON.stringify(row.outcome));
    assert.match(row.outcome.message,/2｜b 37/);
    assert.equal((await service.status(workId)).main.calls.length,0);
  }finally{await service.close();}
});
test('fresh local profile opens its real Main before any inference',async t=>{
  const f=fixture(t),result=initializeHost(f.args);
  const opened=await openServiceHost(result.config);
  try{
    const status=await opened.service.status(opened.workId);
    assert.equal(status.main.calls.length,0);
    assert.deepEqual(status.main.unresolvedCalls,[]);
  }finally{await opened.service.close();}
});
for(const [key,value,pattern] of [
  ['--base-url','http://192.168.1.5:8000/v1',/loopback/],['--max-calls','0',/max-calls/],
  ['--expires-at','2000-01-01T00:00:00Z',/expiry/],['--model','not-a-supported-model',/model/],
  ['--context-window','Infinity',/context-window/],['--expires-at','tomorrow',/utc-iso/],
  ['--expires-at','2099-02-30T00:00:00Z',/invalid-calendar-date/],
])test('invalid setup never writes a partial profile: '+key,t=>{
  const f=fixture(t);f.args[f.args.indexOf(key)+1]=value;
  assert.throws(()=>initializeHost(f.args),pattern);assert.equal(existsSync(f.directory),false);
});
test('unknown/duplicated arguments cannot silently change setup',t=>{
  const f=fixture(t);assert.throws(()=>initializeHost([...f.args,'--max-calls','99']),/arguments/);
  assert.throws(()=>initializeHost([...f.args,'--start','yes']),/arguments/);assert.equal(existsSync(f.directory),false);
});
test('vLLM credential file cannot be stored inside the source checkout',t=>{
  const f=fixture(t),file=fileURLToPath(new URL('../package.json',import.meta.url));
  assert.throws(()=>initializeHost([...f.args,'--served-model','qwen','--api-key-file',file]),/api-key-must-be-outside/);
  assert.equal(existsSync(f.directory),false);
});
for(const [provider,model] of [['openai-codex','gpt-6.1-sol'],['anthropic','claude-opus-5-5']])
test('subscription setup validates its real catalog without executing the supplied CLI: '+provider,async t=>{
  const f=fixture(t),cli=join(dirname(f.directory),'pi.mjs');writeFileSync(cli,'throw Error("must not execute");');
  const args=f.args.slice(0,f.args.indexOf('--base-url'));
  args[args.indexOf('--provider')+1]=provider;args[args.indexOf('--model')+1]=model;args[args.indexOf('--thinking')+1]='medium';
  const result=initializeHost([...args,'--pi-cli',cli]),checked=await diagnoseHost(result.config);
  assert.equal(JSON.parse(readFileSync(result.config)).toolDisclosure,undefined);
  assert.equal(checked.state,'configuration-inspected');assert.equal(checked.loginChecked,false);
  assert.equal(existsSync(join(f.directory,'state')),false);
});
