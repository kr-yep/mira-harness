import test from 'node:test';
import assert from 'node:assert/strict';
import {discoverAgentModels,delegateModelOptions} from '../scripts/discover-agent-models.mjs';
import {nativeModelCatalog,parseAgyModels} from '../scripts/native-model-catalog.mjs';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';

function fixture({piReady=true,nativeReady=false,authExit=true}={}){
  const calls=[];
  const execute=async(_exe,args)=>{
    calls.push(args);
    if(args[0]==='models')return {ok:true,stdout:'Fetching available models...\ngemini-4-argon-medium\tGemini 4 Argon (Medium)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\nclaude-sonnet-5-5-high\tClaude Sonnet (High)'};
    if(args.includes('--list-models'))return {ok:true,stdout:'provider model\nopenai-codex gpt-6-luna\nanthropic claude-opus-5-5\nanthropic claude-fable-5-2\nother unrelated'};
    assert.ok(args.includes('--no-refresh'));
    return {ok:authExit,stdout:JSON.stringify({status:piReady?'ready':'unavailable',secret:'never expose'})};
  };
  const nativeReadiness=async()=>{calls.push(['native-auth']);return {ready:nativeReady,secret:'never expose'};};
  const readNativeModels=async kind=>({state:'observed',models:kind==='codex'?[{model:'gpt-6-luna',supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'ultra'}]}]:[{value:'opus',displayName:'Opus 5.5',supportedEffortLevels:['low','high','xhigh']},{value:'fable',displayName:'Fable 5.2',supportedEffortLevels:['high']},{value:'claude-fable-5-1',displayName:'Fable 5.1'}]});
  return {calls,execute,nativeReadiness,readNativeModels};
}
test('Pi login never establishes native Claude login, and catalog candidates are not model availability',async()=>{
  const f=fixture(),r=await discoverAgentModels({piCli:'fake-pi.js',claude:'fake-claude.exe'},f);
  assert.ok(r.routes['pi-agent'].includes('anthropic/claude-opus-5-5'));
  assert.deepEqual(r.routes['claude-agent'],[]);assert.equal(r.claudeCli.loginReady,false);
  assert.equal(r.modelAvailability,'unverified');assert.equal(r.grantChanges,false);
  assert.doesNotMatch(JSON.stringify(r),/never expose/);
});
test('native login is observed independently of Pi; failed Pi auth cannot report ready',async()=>{
  const f=fixture({nativeReady:true,authExit:false}),r=await discoverAgentModels({piCli:'fake-pi.js',claude:'fake-claude.exe'},f);
  assert.deepEqual(r.routes['pi-agent'],[]);assert.deepEqual(r.routes['claude-agent'],['claude-opus-5-5','claude-fable-5-2']);
  assert.equal(r.providers.anthropic,'unknown');assert.equal(r.modelAvailability,'unverified');
});
test('old apply mode refuses before reading or rewriting a host grant or launching a CLI',async()=>{
  const f=fixture();await assert.rejects(discoverAgentModels({piCli:'fake',apply:'host.json'},f),/discovery-is-read-only/);
  assert.deepEqual(f.calls,[]);
});

test('all three catalogs retain current model families and separate policy from discovery',async()=>{
 const f=fixture({nativeReady:true}),r=await discoverAgentModels({piCli:'pi',claude:'claude',codex:'codex',agy:'agy'},f);
 assert.deepEqual(r.coverage,{codex:true,claude:true,agy:true});
 assert.deepEqual(r.routes.agy,['gemini-4-argon-medium','gemini-4-hydrogen-xhigh']);
 assert.ok(r.routes['pi-agent'].includes('openai-codex/gpt-6-luna'));
 assert.ok(r.routes['claude-agent'].includes('claude-opus-5-5'));
 assert.deepEqual(r.routeEfforts['pi-agent']['openai-codex/gpt-6-luna'],['medium']);
 assert.deepEqual(r.routeEfforts['claude-agent']['claude-opus-5-5'],['low','high','xhigh']);
 assert.ok(r.routes['claude-agent'].includes('claude-fable-5-2'));
 assert.ok(!r.routes['pi-agent'].includes('anthropic/claude-fable-5-2'));
 assert.deepEqual(r.excluded.fable,['claude-fable-5-1']);
 assert.deepEqual(r.excluded.agyNonGoogle,['claude-sonnet-5-5-high']);
 assert.equal(r.inferenceCalls,0);assert.equal(r.grantChanges,false);assert.equal(r.quota,'not-queried');
 assert.deepEqual(r.workerModelOptions['pi-agent'],{'openai-codex/gpt-6-luna:medium':'openai'});
 assert.deepEqual(Object.keys(r.workerModelOptions['claude-agent']),['claude-opus-5-5:low','claude-opus-5-5:high','claude-opus-5-5:xhigh','claude-fable-5-2:high']);
 assert.equal(r.workerModelOptions.agy['gemini-4-hydrogen-xhigh'],'gemini');
 assert.deepEqual(delegateModelOptions(r,{requireAll:true}),r.workerModelOptions);
});

test('one unavailable catalog does not erase the other configured providers or invent models',async()=>{
 const f=fixture({nativeReady:true}),original=f.readNativeModels;
 f.readNativeModels=kind=>{if(kind==='codex')throw Error('secret diagnostic');return original(kind);};
 const r=await discoverAgentModels({piCli:'pi',claude:'claude',codex:'codex',agy:'agy'},f);
 assert.equal(r.coverage.codex,false);assert.equal(r.coverage.claude,true);assert.equal(r.coverage.agy,true);
 assert.equal(r.routes['pi-agent'].some(m=>m.startsWith('openai-codex/')),false);
 assert.doesNotMatch(JSON.stringify(r),/secret diagnostic/);
 assert.throws(()=>delegateModelOptions(r,{requireAll:true}),/delegate-catalog-incomplete/);
});

test('temporary login failure does not remove catalog models from the configuration proposal',async()=>{
 const f=fixture({nativeReady:false,authExit:false});
 const r=await discoverAgentModels({piCli:'pi',claude:'claude',codex:'codex',agy:'agy'},f);
 assert.deepEqual(r.routes['pi-agent'],[]);assert.deepEqual(r.routes['claude-agent'],[]);
 const options=delegateModelOptions(r,{requireAll:true});
 assert.equal(options['pi-agent']['openai-codex/gpt-6-luna:medium'],'openai');
 assert.equal(options['claude-agent']['claude-opus-5-5:xhigh'],'anthropic');
 assert.equal(r.modelAvailability,'unverified');
});

test('new Gemini names are data, not a fixed Argon-only allowlist; malformed duplicates are rejected',()=>{
 assert.deepEqual(parseAgyModels('progress\ngemini-4-hydrogen-high\tHydrogen High\ngemini-next-new-low\tNew Low').map(m=>m.id),
  ['gemini-4-hydrogen-high','gemini-next-new-low']);
 assert.throws(()=>parseAgyModels('gemini-4-argon-high\tA\ngemini-4-argon-high\tA'),/duplicate/);
 assert.throws(()=>parseAgyModels('Fetching failed: credential detail'),/empty/);
});

test('native metadata protocol sends no user/model turn and handles all Codex pages',async()=>{
 for(const kind of ['claude','codex']){
  const requests=[];let starts=0;
  const spawnProcess=(_exe,args)=>{
   starts++;const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();
   const emit=m=>queueMicrotask(()=>child.stdout.write(JSON.stringify(m)+'\n'));
   child.kill=()=>{child.emit('exit',0);return true;};
   child.stdin=new Writable({write(chunk,_enc,done){const m=JSON.parse(chunk.toString());requests.push(m);
    if(kind==='claude'){assert.equal(m.type,'control_request');assert.equal(m.request.subtype,'initialize');
     emit({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{models:[{value:'sonnet',displayName:'Sonnet 5.5',secret:'must not escape'}]}}});
    }else if(m.method==='initialize')emit({id:m.id,result:{}});
    else if(m.method==='model/list')emit({id:m.id,result:{data:[{model:m.params.cursor?'gpt-6-luna':'gpt-6.1-sol',secret:'must not escape'}],nextCursor:m.params.cursor?null:'page-two'}});
    else assert.equal(m.method,'initialized');done();}});
   child.stdin.on('finish',()=>queueMicrotask(()=>child.emit('exit',0)));
   if(kind==='claude'){assert.ok(args.includes('--no-session-persistence'));assert.ok(args.includes('--strict-mcp-config'));}
   return child;
  };
  const r=await nativeModelCatalog(kind,'fixture',{spawnProcess});
  assert.equal(starts,1);assert.equal(r.userPromptsSent,0);assert.doesNotMatch(JSON.stringify(r),/must not escape/);
  assert.equal(r.models.length,kind==='claude'?1:2);assert.equal(requests.some(m=>m.type==='user'||m.method==='turn/start'),false);
 }
});
