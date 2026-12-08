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
  const f=fixture(t),faux=fauxProvider({api:'project-isolation',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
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
