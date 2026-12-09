import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {loadMainHost,readHostJson} from '../src/runtime/host/main-host.mjs';
import {openServiceHost} from '../scripts/service.mjs';
import {createWebAccess} from '../scripts/web.mjs';
import {diagnoseHost} from '../scripts/doctor.mjs';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
import {ContextMemory} from '../src/runtime/context/context-memory.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=()=>fauxAssistantMessage('done');
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mira-project-catalog-')),path=join(root,'host.json'),cleanup=[];
  t.after(async()=>{for(const close of cleanup)await close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-project-catalog-'));rmSync(root,{recursive:true,force:true});});
  for(const id of ['a','b']){mkdirSync(join(root,id));writeFileSync(join(root,id,'note.txt'),id+' FILE MARKER');writeFileSync(join(root,id+'.md'),id+' SOURCE MARKER');}
  const scope=id=>({root:id,files:['note.txt'],writablePaths:['note.txt'],execution:'trusted-local',checks:[
    {id:'check',description:'bounded fixture check',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:1000}]});
  const config={directory:'state',workId:'default',piCli:'missing.js',sources:[],
    grant:{id:'shared',provider:'openai-codex',model:'gpt-6-sol',maxCalls:8,expiresAt:Date.now()+60000},
    projects:['a','b'].map(id=>({id,title:'Project '+id,sources:[{id:'doc',description:'Project source',path:id+'.md'}],workspace:scope(id),
      memory:{file:'memory.sqlite',scopes:['project:'+id],dataClasses:['private']}}))};
  const save=()=>writeFileSync(path,JSON.stringify(config));save();return {root,path,config,save,cleanup};
}

test('host catalog resolves explicit scopes and identities; only memory falls back to the host memory; no auth or ledger effects',async t=>{
  const f=fixture(t);f.config.sources=[{id:'global',path:'a.md',description:'default only'}];f.config.memory={file:'default-memory.sqlite',scopes:['user:owner'],dataClasses:['private']};f.save();
  const host=await loadMainHost(f.path),a=host.resolveProject(host.projects[0]),b=host.resolveProject(host.projects[1]);
  assert.equal(a.workspace.root,join(f.root,'a'));assert.equal(b.workspace.root,join(f.root,'b'));
  assert.deepEqual(a.sources.map(s=>s.id),['doc']);assert.deepEqual(b.memory.scopes,['project:b']);
  assert.equal(a.grant,host.options.grant);assert.equal(a.hostPolicyFingerprint,b.hostPolicyFingerprint);
  assert.equal(existsSync(join(f.root,'state')),false);
  assert.throws(()=>host.resolveProject({id:'unknown',profileHash:a.project.profileHash}),/not-configured/);
  
  a.memory.scopes.push('project:b');assert.deepEqual(host.resolveProject(host.projects[0]).memory.scopes,['project:a']);
  const original=host.projects.map(p=>p.profileHash);f.config.grant={...f.config.grant,id:'next',expiresAt:Date.now()+3600000,maxCalls:25};f.save();
  assert.deepEqual((await loadMainHost(f.path)).projects.map(p=>p.profileHash),original);
  f.config.projects[0].sources=[];delete f.config.projects[0].memory;delete f.config.projects[0].workspace;f.save();
  const changed=await loadMainHost(f.path),scoped=changed.resolveProject(changed.projects[0]);
  // Sources and workspace are never inherited; a project without its own memory uses Mira's memory (2026-12-02).
  assert.deepEqual(scoped.sources,[]);assert.equal(scoped.workspace,undefined);
  assert.deepEqual(scoped.memory,changed.options.memory);assert.match(scoped.memory.file,/default-memory.sqlite$/);
  
});

test('catalog refuses invalid capabilities and protects controls/state/memory across all workspaces',async t=>{
  const f=fixture(t),original=structuredClone(f.config);
  for(const entries of [[{...original.projects[0],grant:original.grant}],[original.projects[0],original.projects[0]],
    [{...original.projects[0],id:'../b'}],[{id:'a',title:'A'}]]){
    f.config.projects=entries;f.save();await assert.rejects(loadMainHost(f.path),/invalid-host-project/);
  }
  f.config.projects=structuredClone(original.projects);f.config.directory='b/state';f.save();await assert.rejects(loadMainHost(f.path),/state-must-be-outside/);
  f.config.directory='state';f.config.projects[0].memory.file='b/memory.sqlite';f.save();await assert.rejects(loadMainHost(f.path),/memory-must-be-outside/);
  f.config.projects=structuredClone(original.projects);f.save();const host=await loadMainHost(f.path);
  const access=join(f.root,'b','access.json');assert.throws(()=>createWebAccess(access,host.workspaceRoots),/outside-workspace/);assert.equal(existsSync(access),false);
  writeFileSync(access,'{"code":"synthetic"}');await assert.rejects(readHostJson(access,host.workspaceRoots),/outside-workspace/);
  const nested=join(f.root,'b','host.json');writeFileSync(nested,JSON.stringify({...f.config,directory:'../state',projects:[{id:'b',title:'B',sources:[],workspace:{...f.config.projects[1].workspace,root:'.'}}]}));
  await assert.rejects(loadMainHost(nested),/control-file-must-be-outside/);
  const doctor=await diagnoseHost(f.path);assert.ok(doctor.checks.some(c=>c.id==='project:a:workspace'&&c.state==='passed'));
  assert.ok(doctor.checks.some(c=>c.id==='project:b:sources'&&c.state==='passed'));assert.equal(doctor.ledgerModified,false);
});

test('real service/HTTP resolve project files, sources, memory and history separately while sharing the grant across reopen',async t=>{
  const f=fixture(t),faux=fauxProvider({api:'project-isolation',tokensPerSecond:0}),models=createModels();models.setProvider(faux.provider);
  f.config.grant.maxCalls=10;f.save();
  const loader=async(...args)=>{const host=await loadMainHost(...args);Object.assign(host.options,{models,authorize:async()=>({apiKey:'synthetic'}),
    grant:{...host.options.grant,provider:'faux',model:'faux-1'}});return host;};
  const memory=new ContextMemory(join(f.root,'memory.sqlite'));
  for(const id of ['a','b'])memory.write('seed-'+id,{id:'memory-'+id,expectedVersion:0,scope:'project:'+id,kind:'fact',title:id+' MEMORY MARKER',statement:id+' private body',conditions:'Within project',topics:[],
    origin:'user-statement',status:'active',dataClass:'private',source:{kind:'user-message',ref:'seed',hash:digest(id),quote:id},reason:'fixture'},f.config.projects.find(p=>p.id===id).memory);
  memory.close();let session,web,auth;
  const start=async()=>{session=await openServiceHost(f.path,undefined,{loader});web=await serveMainWeb({...session,accessCode:'synthetic-project-catalog-access-code-0123456789',port:0});
    const response=await fetch(web.origin+'/api/login',{method:'POST',headers:{Origin:web.origin,'Content-Type':'application/json'},body:JSON.stringify({code:'synthetic-project-catalog-access-code-0123456789'})});
    auth={Cookie:response.headers.get('set-cookie').split(';')[0],'X-Mira-CSRF':(await response.json()).csrf};};
  const stop=async()=>{await web?.close();await session?.service.close();};f.cleanup.push(stop);await start();
  const request=(path,data)=>fetch(web.origin+path,{method:data?'POST':'GET',headers:{...auth,Origin:web.origin,'Content-Type':'application/json'},body:data?JSON.stringify(data):undefined});
  assert.equal((await fetch(web.origin+'/api/projects')).status,401);
  assert.deepEqual(await (await request('/api/projects')).json(),{items:[{id:'a',title:'Project a',acceptsPdf:false},{id:'b',title:'Project b',acceptsPdf:false}]});
  const chats={};for(const id of ['a','b'])chats[id]=await (await request('/api/conversations',{clientRequestId:'new-'+id,projectId:id})).json();
  assert.equal((await request('/api/conversations',{clientRequestId:'new-a',projectId:'b'})).status,409);
  assert.equal((await request('/api/conversations',{clientRequestId:'unknown',projectId:'unknown'})).status,404);
  const send=async(chat,key,text)=>{const result=await request('/api/messages?conversation='+chat.id,{clientRequestId:key,message:text,revision:1});assert.equal(result.status,202);
    const item=await result.json();await session.service.waitForIdle();return session.service.inbox.get(item.id);};
  for(const id of ['a','b']){
    faux.setResponses([()=>call('read_context',{id:'doc'}),c=>{assert.match(JSON.stringify(last(c)),new RegExp(id+' SOURCE MARKER'));return call('read_files',{paths:['note.txt']});},c=>{
      const text=JSON.stringify(c);assert.match(text,new RegExp(id+' FILE MARKER'));assert.match(text,new RegExp(id+' MEMORY MARKER'));
      assert.doesNotMatch(text,new RegExp((id==='a'?'b':'a')+' (SOURCE|FILE|MEMORY) MARKER'));
      return call('edit_files',{edits:[{path:'note.txt',find:id+' FILE MARKER',replace:id+' EDITED'}]});},
      c=>{assert.deepEqual(last(c).written,['note.txt']);return fauxAssistantMessage('done');}]);
    assert.equal((await send(chats[id],'first',id+' conversation history marker')).state,'answered');
    assert.equal(readFileSync(join(f.root,id,'note.txt'),'utf8'),id+' EDITED');
    if(id==='a')assert.equal(readFileSync(join(f.root,'b','note.txt'),'utf8'),'b FILE MARKER');
    assert.deepEqual((await session.service.memoryExport(chats[id].workId)).records.map(r=>r.current.id),['memory-'+id]);
    const state=await (await request('/api/state?conversation='+chats[id].id)).json();assert.deepEqual(state.project,{id,title:'Project '+id});assert.equal(state.projectsEnabled,true);
  }
  const another=await (await request('/api/conversations',{clientRequestId:'another-a',projectId:'a'})).json();
  faux.setResponses([()=>call('find_conversation_history',{query:'conversation history marker'}),c=>{const text=JSON.stringify(last(c));assert.match(text,/a conversation history marker/);assert.doesNotMatch(text,/b conversation history marker/);return finish();}]);
  assert.equal((await send(another,'history','Find earlier conversation history marker')).state,'answered');assert.equal(faux.state.callCount,10);
  await stop();await start();assert.deepEqual((await (await request('/api/conversations',{clientRequestId:'new-a',projectId:'a'})).json()).project,chats.a.project);
  assert.equal((await send(chats.a,'first','a conversation history marker')).state,'answered');assert.equal(faux.state.callCount,10);
  assert.equal((await send(chats.b,'over-limit','No budget reset')).state,'blocked');assert.equal(faux.state.callCount,10);
});

test('a changed host file still opens every stored project conversation and keeps its binding',async t=>{
  const f=fixture(t);let host=await openServiceHost(f.path);f.cleanup.push(()=>host.service.close());const chats=[];
  for(const id of ['a','b']){const chat=host.service.createConversation('new-'+id,id);chats.push(chat);await host.service.status(chat.workId);}
  await host.service.close();
  const next=structuredClone(f.config);next.grant={...next.grant,id:'successor',maxCalls:16,expiresAt:Date.now()+3600000};
  next.projects[0].sources=[];
  const nextPath=join(f.root,'approved.json');writeFileSync(nextPath,JSON.stringify(next));
  host=await openServiceHost(nextPath);
  try{for(const chat of chats){assert.deepEqual(host.service.inbox.conversation(chat.id).project,chat.project);
    await host.service.status(chat.workId);}
    const newChat=host.service.createConversation('third','b');assert.deepEqual(newChat.project,chats[1].project);await host.service.status(newChat.workId);
  }finally{await host.service.close();}
  const db=new DatabaseSync(join(f.root,'state','main.sqlite'),{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) AS n FROM calls').get().n,0);}finally{db.close();}
});

test('removing a project does not silently rebind unopened saved conversations',async t=>{
  const f=fixture(t);let host=await openServiceHost(f.path);f.cleanup.push(()=>host.service.close());
  const chat=host.service.createConversation('new-a','a');await host.service.close();
  f.config.projects=f.config.projects.filter(project=>project.id!=='a');f.save();host=await openServiceHost(f.path);
  await assert.rejects(host.service.status(chat.workId),/conversation-project-not-configured/);
  assert.equal(existsSync(join(f.root,'state','main.sqlite')),false);
});

test('service history crosses projects sharing personal memory and redacts withdrawn sources on reopen',async t=>{
  const f=fixture(t),faux=fauxProvider({api:'personal-project-history',tokensPerSecond:0}),models=createModels();
  models.setProvider(faux.provider);
  f.config.grant.maxCalls=40;
  f.config.memory={file:'memory.sqlite',scopes:['user:owner'],dataClasses:['private'],personal:true};
  delete f.config.projects[0].memory;
  f.config.projects[1].memory.personal=true;
  f.save();
  const loader=async(...args)=>{const host=await loadMainHost(...args);Object.assign(host.options,{models,authorize:async()=>({apiKey:'synthetic'}),
    grant:{...host.options.grant,provider:'faux',model:'faux-1'}});return host;};
  const start=()=>openServiceHost(f.path,undefined,{loader});
  let {service,conversationId,workId}=await start();f.cleanup.push(()=>service.close());
  const general={id:conversationId,workId},project=service.createConversation('project-source','a'),separate=service.createConversation('separate-source','b');
  const send=async(chat,key,message,revision=1)=>{
    const input=await service.submit(chat.id,key,chat.workId,message,revision);
    await service.waitForIdle();
    assert.equal(service.inbox.get(input.id).state,'answered');
    return input.id;
  };
  const readArgs=({workId,revision,requestId})=>({workId,revision,requestId});
  const marker='retired-project-detail',generalText=marker+'。\n共同歷史 一般來源。',projectText=marker+'。\n共同歷史 專案來源。';
  const capture={id:'withdrawn-detail',expectedVersion:0,scope:'user:owner',kind:'fact',title:'Project detail',statement:marker,
    conditions:'Project discussion',topics:[],origin:'user-statement',evidence:'current-request',quote:marker,reason:'Owner stated it'};
  faux.setResponses([finish(),call('remember',capture),c=>{assert.equal(last(c).status,'active');return finish();},finish()]);
  await send(general,'general-original',generalText);
  await send(project,'project-original',projectText);
  const separateId=await send(separate,'separate-original','共同歷史 獨立來源。');
  await service.close();

  const mainFile=join(f.root,'state','main.sqlite'),db=new DatabaseSync(mainFile);
  try{db.prepare('UPDATE state SET value=? WHERE key=?').run(JSON.stringify({project:{id:'a'}}),'host:'+project.workId);}
  finally{db.close();}
  const versions=()=>[mainFile,join(f.root,'state','service.sqlite'),join(f.root,'memory.sqlite')].map(file=>{
    const db=new DatabaseSync(file,{readOnly:true});
    try{return db.prepare('PRAGMA user_version').get().user_version;}finally{db.close();}
  });
  const before=versions();assert.equal(before[2],1);
  ({service}=await start());

  const generalReader=service.createConversation('general-reader');
  faux.setResponses([call('find_conversation_history',{query:'共同歷史'}),c=>{
    const {items,total}=last(c);assert.equal(total,2);
    assert.deepEqual(items.map(({workId,project})=>[workId,project]),[[general.workId,undefined],[project.workId,'a']]);
    return call('read_conversation_turn',readArgs(items[1]));
  },c=>{assert.equal(last(c).text,projectText);return call('read_conversation_turn',{workId:separate.workId,revision:1,requestId:separateId});},
  c=>{assert.match(JSON.stringify(c.messages.at(-1)),/conversation-history-not-in-scope/);return finish();}]);
  await send(generalReader,'general-lookup','查找以前的對話。');
  const projectReader=service.createConversation('project-reader','a');
  faux.setResponses([call('find_conversation_history',{query:'共同歷史'}),c=>{
    const {items,total}=last(c);assert.equal(total,2);
    assert.deepEqual(items.map(({workId,project})=>[workId,project]),[[project.workId,'a'],[general.workId,undefined]]);
    return call('read_conversation_turn',readArgs(items[1]));
  },c=>{assert.equal(last(c).text,generalText);return finish();}]);
  await send(projectReader,'project-lookup','查找一般對話的原文。');

  const separateReader=service.createConversation('separate-reader','b');
  faux.setResponses([call('find_conversation_history',{query:'共同歷史'}),c=>{
    assert.deepEqual(last(c).items.map(({workId})=>workId),[separate.workId]);return finish();
  }]);
  await send(separateReader,'separate-lookup','查找專案內的歷史。');
  const retract=service.createConversation('retract');
  faux.setResponses([call('retract_memory',{id:capture.id,expectedVersion:1,quote:'忘記這則專案細節',reason:'Owner withdrew it'}),
    c=>{assert.equal(last(c).status,'retracted');return finish();}]);
  await send(retract,'withdraw','忘記這則專案細節');

  const after=service.createConversation('after-withdrawal');
  faux.setResponses([call('find_conversation_history',{query:marker}),c=>{
    assert.equal(last(c).total,0);return call('find_conversation_history',{query:'共同歷史'});
  },c=>{
    const {items,total}=last(c);assert.equal(total,2);
    assert.deepEqual(items.map(({workId,redacted})=>[workId,redacted]),[[general.workId,true],[project.workId,true]]);
    return call('read_conversation_turn',readArgs(items[1]));
  },c=>{
    const turn=last(c);assert.equal(turn.redacted,true);assert.match(turn.text,/共同歷史 專案來源/);
    assert.ok(!turn.text.includes(marker));return finish();
  }]);
  await send(after,'redacted-lookup','查找保留的歷史。');

  await service.amend(general.workId,1);
  faux.setResponses([c=>{
    const history=c.messages.find(m=>m.role==='system').sections.work_history;
    assert.match(history,/共同歷史 一般來源/);assert.ok(!history.includes(marker));return finish();
  }]);
  await send(general,'continue','接續一般對話。',2);
  await service.close();
  assert.deepEqual(versions(),before);
});
