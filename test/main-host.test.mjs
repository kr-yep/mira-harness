import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {loadMainHost,readHostJson} from '../src/runtime/host/main-host.mjs';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mira-main-host-')),path=join(root,'host.json');
  mkdirSync(join(root,'project'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config={directory:'state',workId:'example',piCli:'missing-cli.js',sources:[{id:'one',path:'source.md'}],
    grant:{id:'bounded',provider:'openai-codex',model:'gpt-6-sol',maxCalls:1,expiresAt:Date.now()+60000},
    workspace:{root:'project',checks:[{id:'check',executable:'check.cmd'}]},recoveryFile:'recovery.json',workerDataScope:'official-task-context'};
  return {root,path,config,save(value=config){writeFileSync(path,JSON.stringify(value));}};
}
test('native quota executable is host-owned and outside Main and child candidate workspaces',async t=>{
 const f=fixture(t),safe=join(f.root,'codex.exe'),candidate=join(f.root,'candidate');mkdirSync(candidate);
 for(const file of [safe,join(f.root,'project','codex.exe'),join(candidate,'codex.exe')])writeFileSync(file,'fixture, never executed');
 f.config.codexUsageCli=safe;f.save();const host=await loadMainHost(f.path);
 assert.equal(host.options.providerUsage.view().state,'not-queried');await host.options.providerUsage.close();
 f.config.codexUsageCli=4;f.save();await assert.rejects(loadMainHost(f.path),/host-path-required/);
 f.config.codexUsageCli=join(f.root,'project','codex.exe');f.save();await assert.rejects(loadMainHost(f.path),/outside-workspaces/);
 f.config.agentRoutes=[{route:'pi-agent',executable:process.execPath,prefixArgs:['fake-pi.js'],stateDir:'agent-state',loopChecks:['check'],maxRepairs:1,
  grant:{id:'agent',expiresAt:Date.now()+60000,maxCalls:1,timeoutMs:60000,cwd:'project',models:{'openai-codex/gpt-6.1-sol:medium':'openai'},candidateWorkspace:{root:'candidate'}}}];
 f.config.codexUsageCli=join(candidate,'codex.exe');f.save();await assert.rejects(loadMainHost(f.path),/outside-workspaces/);
});

test('host quota observation is passive and shared across projects without changing execution profiles',async t=>{
 const f=fixture(t);f.config.projects=[{id:'one',title:'One',sources:[]}];f.save();
 const first=await loadMainHost(f.path);
 assert.equal(first.options.providerUsage.view().state,'not-queried');assert.equal(existsSync(join(f.root,'state')),false);
 assert.equal(first.resolveProject(first.projects[0]).providerUsage,first.options.providerUsage);
 f.config.providerUsage={maxAgeMs:5000,minRefreshMs:1000};f.save();const tuned=await loadMainHost(f.path);
 assert.deepEqual(tuned.options.providerUsage.policy,f.config.providerUsage);
 
 f.config.providerUsage=false;f.save();assert.equal((await loadMainHost(f.path)).options.providerUsage,undefined);
 f.config.providerUsage={maxAgeMs:0,minRefreshMs:1};f.save();await assert.rejects(loadMainHost(f.path),/invalid-provider-usage-policy/);
});
test('Opus host keeps project identity, ignores an old piWorkerGrant key and denies OpenAI worker admission',async t=>{
  const f=fixture(t);f.config.projects=[{id:'one',title:'One',sources:[],workspace:f.config.workspace}];f.save();
  const before=await loadMainHost(f.path);
  f.config.grant={...f.config.grant,id:'anthropic-owner',provider:'anthropic',model:'claude-opus-5-5'};
  f.config.mainModel='claude-opus-5-5';f.config.thinking='medium';f.config.disabledProviders=['openai'];
  f.config.piWorkerGrant={id:'old-pi',models:{'gpt-6-luna':['high']},maxCalls:5,expiresAt:Date.now()+60000,timeoutMs:1000};f.save();
  const host=await loadMainHost(f.path);
  assert.deepEqual(host.projects,before.projects);assert.equal(host.options.piWorkerGrant,undefined);assert.equal(host.options.approvePiWorker,undefined);
  assert.equal(host.options.approveWorker({model:'gpt-6-sol'}),false);
  assert.equal(host.options.approveWorker({model:'gemini-3.8-flash-high'}),true);
  assert.equal(existsSync(host.options.directory),false);
  
  f.config.grant.provider='openai-codex';f.save();await assert.rejects(loadMainHost(f.path),/main-provider-disabled/);
});
test('Anthropic host checks the selected Sonnet model, including a grant-model default, through the actual CLI boundary',async t=>{
  const f=fixture(t),argsPath=join(f.root,'auth-args.json'),cliPath=join(f.root,'auth-fixture.cjs');
  writeFileSync(cliPath,`require('node:fs').writeFileSync(${JSON.stringify(argsPath)},JSON.stringify(process.argv.slice(2)));\n`+
    `process.stdout.write(JSON.stringify({status:'ready',provider:'anthropic',authType:'oauth',credentials:'sk-ant-oat-synthetic-secret'}));`);
  f.config.piCli=cliPath;f.config.grant={...f.config.grant,provider:'anthropic',model:'claude-opus-5-5'};
  f.config.mainModel='claude-sonnet-5-5';f.config.thinking='medium';f.config.disabledProviders=['openai'];f.save();
  const selected=await loadMainHost(f.path);
  assert.equal(existsSync(argsPath),false);assert.equal(selected.options.grant.model,'claude-opus-5-5');
  assert.equal(selected.options.mainModel,'claude-sonnet-5-5');
  await selected.options.authorize();
  assert.deepEqual(JSON.parse(readFileSync(argsPath,'utf8')),
    ['auth','check','--provider','anthropic','--model','claude-sonnet-5-5','--json','--credentials']);
  delete f.config.mainModel;f.config.grant.model='claude-sonnet-5-5';f.save();
  const grantDefault=await loadMainHost(f.path);await grantDefault.options.authorize();
  assert.equal(JSON.parse(readFileSync(argsPath,'utf8'))[5],'claude-sonnet-5-5');
  assert.equal(existsSync(join(f.root,'state')),false);
});
test('private text intake is passive, changes host policy identity, and leaves legacy/project capability shapes intact',async t=>{
 const f=fixture(t);f.save();const original=await loadMainHost(f.path);
 assert.equal(Object.hasOwn(original,'inputFileIntake'),false);
 f.config.inputFiles={format:'utf8-text',maxBytes:65536,allowedExtensions:['.md','.txt']};f.save();const enabled=await loadMainHost(f.path);
 assert.deepEqual(enabled.inputFileIntake,{directory:join(f.root,'state'),policy:{maxBytes:65536,allowedExtensions:['.md','.txt']}});
 assert.equal(enabled.options.inputFiles,undefined);assert.equal(existsSync(enabled.options.directory),false);
 
 
 f.config.inputFiles.maxBytes=131072;f.save();const changed=await loadMainHost(f.path);
 
 delete f.config.inputFiles;f.save();
});

test('a host file that still names the retired toolDisclosure setting loads with unchanged work authority',async t=>{
 const f=fixture(t);f.save();const original=await loadMainHost(f.path);
 f.config.toolDisclosure='on-demand-v1';f.save();const legacy=await loadMainHost(f.path);
 assert.equal(legacy.options.toolDisclosure,undefined);
 
 
 
 assert.equal(existsSync(legacy.options.directory),false);
});
test('intake rejects unqualified formats, implicit storage paths and unauthorized worker/private-data routes without state',async t=>{
 const f=fixture(t),profile={format:'utf8-text',maxBytes:65536,allowedExtensions:['.md']};
 for(const inputFiles of [{...profile,directory:'elsewhere'},{...profile,format:'binary'},{...profile,allowedExtensions:['.pdf']},
  {...profile,maxBytes:4*1024*1024+1},{...profile,allowedExtensions:['.md','.md']}]){
  f.save({...f.config,inputFiles});await assert.rejects(loadMainHost(f.path),/input-file/);assert.equal(existsSync(join(f.root,'state')),false);
 }
 f.save({...f.config,inputFiles:profile,openRouterWorker:{}});await assert.rejects(loadMainHost(f.path),/private-worker-egress/);
 f.save({...f.config,inputFiles:profile,workerGrant:{},workerDataScope:'public-only'});await assert.rejects(loadMainHost(f.path),/authorized-worker-scope/);
});

test('private intake and approved-source OpenRouter coexist passively with pinned source policy identities',async t=>{
 const f=fixture(t),sha256=createHash('sha256').update('public source').digest('hex');
 const config={...f.config,inputFiles:{format:'utf8-text',maxBytes:65536,allowedExtensions:['.md']},
  openRouterBudget:{monthlyLimitMicros:50_000_000},openRouterWorker:{grant:{id:'free-source',expiresAt:Date.now()+60000,maxCalls:20,timeoutMs:1000,
   routes:{chosen:{modelId:'test/model:free',upstream:'test',maxOutputTokens:100,maxRequestMicros:0}}},billing:{mode:'zero-priced-only',evidence:'synthetic-free'},
   egress:{mode:'approved-source-context',blockedTerms:[],sources:[{sourceId:'public',sha256}]}}};
 f.save(config);const first=await loadMainHost(f.path);assert.deepEqual(first.options.openRouterWorker.sourceEgress,config.openRouterWorker.egress);
 assert.equal(existsSync(first.options.directory),false);
 config.openRouterWorker.egress.sources[0].sha256='0'.repeat(64);f.save(config);const changed=await loadMainHost(f.path);
 
 
 config.openRouterWorker.egress.sources=[];f.save(config);await assert.rejects(loadMainHost(f.path),/approved-source-egress-policy/);
 assert.equal(existsSync(first.options.directory),false);
});
test('Sol host keeps local worker profile and authorization separate from Pi without inference',async t=>{
  const f=fixture(t);f.save();const original=(await loadMainHost(f.path)).options;
  f.config.localWorker={baseUrl:'http://127.0.0.1:8818/v1',model:'Qwen3.8-27B',contextWindow:65536,
    maxTokens:16384,reasoning:'xhigh',sampling:'qwen3.8-official-v1'};
  f.config.localWorkerGrant={id:'local-only',maxCalls:8,expiresAt:Date.now()+60000,timeoutMs:600000,maxConcurrent:1};
  f.save();const hybrid=(await loadMainHost(f.path)).options;
  assert.equal(hybrid.models.getModel('local-openai','Qwen3.8-27B'),undefined);
  assert.equal(hybrid.localWorker.connection.models.getModel('openai-codex','gpt-6-sol'),undefined);
  assert.equal(hybrid.localWorker.connection.config.model,'Qwen3.8-27B');assert.equal(hybrid.approveLocalWorker(),true);
  assert.equal(existsSync(hybrid.directory),false);
  
  
  f.config.localWorkerGrant={...f.config.localWorkerGrant,maxCalls:9};f.save();const renewed=(await loadMainHost(f.path)).options;
  
  
  f.config.localWorker.baseUrl='http://127.0.0.1:8819/v1';f.config.workerDataScope='unapproved';f.save();
  const changed=(await loadMainHost(f.path)).options;
  assert.equal(changed.approveLocalWorker(),false);
  delete f.config.localWorkerGrant;f.save();await assert.rejects(loadMainHost(f.path),/profile-and-grant-required/);
});
test('shared host loader resolves paths without invoking credentials or creating runtime state',async t=>{
  const f=fixture(t);f.save();const {options,recoveryPath}=await loadMainHost(f.path);
  assert.equal(options.directory,join(f.root,'state'));assert.equal(options.workspace.root,join(f.root,'project'));
  assert.equal(options.sources[0].path,join(f.root,'source.md'));assert.equal(options.workspace.checks[0].executable,join(f.root,'check.cmd'));
  assert.equal(recoveryPath,join(f.root,'recovery.json'));
  assert.equal(existsSync(options.directory),false);
});
test('local host is passive, pins tuning into recovery identity, and needs no Pi login',async t=>{
  const f=fixture(t);delete f.config.piCli;
  f.config.grant={...f.config.grant,provider:'local-openai',model:'Qwen3.8-27B'};
  f.config.thinking='none';
  f.config.localMain={baseUrl:'http://127.0.0.1:8818/v1',model:'Qwen3.8-27B',contextWindow:32768,maxTokens:4096,reasoning:'none'};
  f.save();const {options}=await loadMainHost(f.path);
  assert.equal(existsSync(options.directory),false);assert.match(options.connectionProfile,/^[a-f0-9]{64}$/);
  
  f.save({...f.config,piCli:'missing-cli.js',piWorkerGrant:{id:'separate-worker'}});
  const workers=(await loadMainHost(f.path)).options;
  assert.equal(workers.piModels,undefined);assert.equal(workers.piWorkerGrant,undefined);
  assert.equal(workers.models.getModel('openai-codex','gpt-6.1-sol'),undefined);assert.equal(existsSync(options.directory),false);
  f.config.localMain.baseUrl='http://127.0.0.1:8819/v1';f.save();const changed=(await loadMainHost(f.path)).options;
  
  
  f.save({...f.config,thinking:'medium'});await assert.rejects(loadMainHost(f.path),/profile-mismatch/);
  f.save({...f.config,mainModel:'gpt-6.1-sol'});await assert.rejects(loadMainHost(f.path),/catalog/);
  f.save({...f.config,localMain:{...f.config.localMain,baseUrl:'http://localhost:8818/v1'}});
  await assert.rejects(loadMainHost(f.path),/literal-loopback/);
});
test('host-pinned local deadline reaches MainOptions and all persistent policy identities without inference',async t=>{
  const f=fixture(t);delete f.config.piCli;f.config.grant={...f.config.grant,provider:'local-openai',model:'Qwen3.8-27B'};
  f.config.thinking='xhigh';f.config.localMain={baseUrl:'http://127.0.0.1:8818/v1',model:'Qwen3.8-27B',contextWindow:98304,maxTokens:32768,reasoning:'xhigh',sampling:'qwen3.8-official-v1'};
  f.save();const legacy=(await loadMainHost(f.path)).options;assert.equal(legacy.localRequestTimeoutMs,undefined);
  
  f.config.localMain.requestTimeoutMs=1800000;f.save();const opted=(await loadMainHost(f.path)).options;
  assert.equal(opted.localRequestTimeoutMs,1800000);
  assert.notEqual(opted.connectionProfile,legacy.connectionProfile);
  assert.equal(existsSync(opted.directory),false);
  f.config.localMain.requestTimeoutMs=1799999;f.save();const changed=(await loadMainHost(f.path)).options;
  assert.notEqual(changed.connectionProfile,opted.connectionProfile);
  
});

test('project knowledge opt-in participates in capabilities and refuses arbitrary storage paths or root scope',async t=>{
  const f=fixture(t);f.config.projects=[{id:'one',title:'One',sources:[],workspace:f.config.workspace}];f.save();
  const old=await loadMainHost(f.path),oldProject=old.projects[0];
  f.config.projects[0].knowledge={scope:'project'};f.save();const enabled=await loadMainHost(f.path);
  
  assert.deepEqual(enabled.resolveProject(enabled.projects[0]).knowledge,{scope:'project'});
  
  assert.equal(existsSync(enabled.options.directory),false);
  f.config.projects[0].knowledge={scope:'project',directory:'private'};f.save();
  await assert.rejects(loadMainHost(f.path),/project-knowledge/);
  delete f.config.projects[0].knowledge;f.config.knowledge={scope:'project'};f.save();
  await assert.rejects(loadMainHost(f.path),/project-knowledge/);
});
test('host skill config loads an ESM-only Pi SDK export and resolves explicit reference files',async t=>{
 const f=fixture(t),sdk=join(f.root,'pi-sdk');mkdirSync(join(sdk,'dist','bundle'),{recursive:true});
 writeFileSync(join(sdk,'package.json'),JSON.stringify({name:'@earendil-works/pi-coding-agent',type:'module',exports:{'.':{import:'./dist/index.js'}}}));
 writeFileSync(join(sdk,'dist','bundle','cli.js'),'');
 writeFileSync(join(sdk,'dist','index.js'),`import {dirname} from 'node:path';
 export function loadSkills(options){if(options.includeDefaults!==false)throw Error('default-scan');
 return {diagnostics:[],skills:options.skillPaths.map(filePath=>({filePath,baseDir:dirname(filePath),
 name:'host-skill',description:'Host procedure',disableModelInvocation:false}))};}`);
 writeFileSync(join(f.root,'SKILL.md'),'HOST SKILL BODY');writeFileSync(join(f.root,'ref.md'),'REFERENCE');
 f.save({...f.config,piCli:'pi-sdk/dist/bundle/cli.js',skills:[{path:'SKILL.md',references:[{path:'ref.md',description:'Example'}]}]});
 const {options}=await loadMainHost(f.path);assert.equal(options.sources.length,3);
 assert.equal(options.sources[1].skill.name,'host-skill');assert.equal(options.sources[2].path,join(f.root,'ref.md'));
 assert.equal(options.sources[2].skill.entryId,options.sources[1].id);assert.ok(!JSON.stringify(options.sources).includes('HOST SKILL BODY'));
});
test('host loader rejects unsupported routes/models and writable control paths, including state through a junction',async t=>{
  const f=fixture(t);
  f.save({...f.config,grant:{...f.config.grant,provider:'other'}});await assert.rejects(loadMainHost(f.path),/subscription/);
  f.save({...f.config,grant:{...f.config.grant,model:'not-installed'}});await assert.rejects(loadMainHost(f.path),/catalog/);
  f.save({...f.config,directory:'project/state'});await assert.rejects(loadMainHost(f.path),/state-must-be-outside/);
  symlinkSync(join(f.root,'project'),join(f.root,'alias'),process.platform==='win32'?'junction':'dir');
  f.save({...f.config,directory:'alias/not-yet-created/state'});await assert.rejects(loadMainHost(f.path),/state-must-be-outside/);
  const unsafe=join(f.root,'project','host.json');writeFileSync(unsafe,JSON.stringify({...f.config,workspace:{root:'.',checks:[]}}));
  await assert.rejects(loadMainHost(unsafe),/control-file-must-be-outside/);
  f.save([]);await assert.rejects(readHostJson(f.path),/invalid-host-config/);
});
test('service status command exposes host recovery IDs without contacting Pi or executing queued work',async t=>{
  const f=fixture(t);f.save({...f.config,sources:[],workspace:undefined});
  const {stdout}=await promisify(execFile)(process.execPath,['--experimental-strip-types',
    fileURLToPath(new URL('../scripts/service.mjs',import.meta.url)),'--config',f.path,'--status'],{windowsHide:true});
  const status=JSON.parse(stdout);assert.deepEqual(status.main.calls,[]);assert.deepEqual(status.inputs,[]);
  assert.equal(status.main.binding.workId,'example');assert.equal(status.paused,false);
});

test('host CLI lists and inspects a saved web conversation without sending its queued input',async t=>{
  const f=fixture(t);f.save({...f.config,sources:[],workspace:undefined});mkdirSync(join(f.root,'state'));
  const inbox=new ServiceInbox(join(f.root,'state','service.sqlite')),chat=inbox.createConversation('web-created');
  inbox.submit({conversationId:chat.id,clientRequestId:'queued',binding:{workId:chat.workId,revision:1},message:'pending web work'});inbox.close();
  const command=[fileURLToPath(new URL('../scripts/service.mjs',import.meta.url)),'--config',f.path];
  const run=(...args)=>promisify(execFile)(process.execPath,[...command,...args],{windowsHide:true});
  const list=(await run('--list-conversations')).stdout.trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(list.length,2);assert.ok(list.some(row=>row.id===chat.id&&row.title==='pending web work'));
  const status=JSON.parse((await run('--conversation',chat.id,'--status')).stdout);
  assert.equal(status.main.binding.workId,chat.workId);assert.deepEqual(status.main.calls,[]);
  assert.equal(status.inputs.length,1);assert.equal(status.inputs[0].state,'queued');
  await assert.rejects(run('--conversation','unknown','--status'),/conversation-not-found/);
});

test('host without a project resolver refuses a bound conversation instead of applying default capabilities',async t=>{
  const f=fixture(t);f.save({...f.config,sources:[],workspace:undefined});mkdirSync(join(f.root,'state'));
  const inbox=new ServiceInbox(join(f.root,'state','service.sqlite'));
  const chat=inbox.createConversation('bound',{id:'other-project',profileHash:'a'.repeat(64)});inbox.close();
  await assert.rejects(promisify(execFile)(process.execPath,['--experimental-strip-types',
    fileURLToPath(new URL('../scripts/service.mjs',import.meta.url)),'--config',f.path,'--conversation',chat.id,'--status'],
    {windowsHide:true}),/conversation-project-not-configured/);
  assert.equal(existsSync(join(f.root,'state','main.sqlite')),false);
  const reopened=new ServiceInbox(join(f.root,'state','service.sqlite'));
  try{assert.deepEqual(reopened.conversation(chat.id),chat);assert.deepEqual(reopened.list(chat.workId),[]);}finally{reopened.close();}
});
test('OpenRouter loader resolves host paths without authentication or runtime writes; a retired modelLearning key is ignored',async t=>{
 const f=fixture(t);f.save({...f.config,modelLearning:{learning:{catalog:'learn.sqlite',scope:'root'},modelRulesFile:'rules.json'},
   openRouterBudget:{monthlyLimitMicros:50_000_000},openRouterWorker:{grant:{id:'free-daily',expiresAt:Date.now()+60000,
     maxCalls:20,timeoutMs:1000,routes:{chosen:{modelId:'test/model:free',upstream:'test',maxOutputTokens:100,maxRequestMicros:0}}},
     billing:{mode:'zero-priced-only',evidence:'host-free-route-policy'},egress:{}}});
 const {options}=await loadMainHost(f.path);
 assert.equal(options.modelLearning,undefined);assert.equal(options.openRouterWorker.grant.id,'free-daily');
 assert.equal(existsSync(options.directory),false);assert.equal(existsSync(join(f.root,'learn.sqlite')),false);
 assert.equal(typeof options.openRouterWorker.options.authorize,'function');
});
test('project entries that still name retired Learn settings load with the same project binding and fingerprint',async t=>{
 const f=fixture(t);f.config.projects=[{id:'one',title:'Project one',sources:[]}];f.save();
 const before=await loadMainHost(f.path),project=before.projects[0];
 f.config.modelLearning={learning:{catalog:'root-learn.sqlite',scope:'root'},modelRulesFile:'root-rules.json'};
 f.config.projects[0].learning={catalog:'project-learn.sqlite',scope:'one'};
 f.config.projects[0].modelLearning={learning:{catalog:'project-learn.sqlite',scope:'one'},modelRulesFile:'project-rules.json'};f.save();
 const after=await loadMainHost(f.path);assert.equal(after.projects[0].profileHash,project.profileHash);
 
 assert.equal(after.resolveProject(project).modelLearning,undefined);assert.equal(after.resolveProject(project).learning,undefined);
});


test('native Claude display never hides an independently configured Pi account used for admission',async t=>{
 const f=fixture(t);f.config.grant={...f.config.grant,provider:'anthropic',model:'claude-opus-5-5'};
 f.config.agentRoutes=[{route:'claude-review',executable:process.execPath,stateDir:'native-review-state',
  grant:{id:'review',expiresAt:Date.now()+60000,maxCalls:1,timeoutMs:60000,cwd:'project',models:{'claude-opus-5-5:xhigh':'anthropic'}}}];
 f.save();const host=await loadMainHost(f.path),routes=host.options.providerUsage.view().displayRoutes;
 assert.ok(routes.some(r=>r.key==='claudeCli'));assert.ok(routes.some(r=>r.key==='claude'));
 assert.match(routes.find(r=>r.key==='claude').label,/合併准入/);await host.options.providerUsage.close();
});

test('the owner sets the quota reserve percentage in the host config; default 20, bad values refused',async t=>{
  const f=fixture(t);f.config.quotaReserve=true;f.save();
  const plain=await loadMainHost(f.path);assert.equal(plain.options.quotaReserve.maxUsedPercent,80);await plain.options.providerUsage.close();
  f.config.quotaReservePercent=30;f.save();
  const tuned=await loadMainHost(f.path);assert.equal(tuned.options.quotaReserve.maxUsedPercent,70);await tuned.options.providerUsage.close();
  for(const bad of [-1,100,'20',Number.NaN]){f.config.quotaReservePercent=bad;f.save();await assert.rejects(loadMainHost(f.path),/invalid-quota-reserve-percent/);}
  delete f.config.quotaReserve;f.config.quotaReservePercent=30;f.save();
  await assert.rejects(loadMainHost(f.path),/quota-reserve-percent-without-quota-reserve/);
});
