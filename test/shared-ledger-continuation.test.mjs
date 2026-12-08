import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'}),finish=()=>fauxAssistantMessage('current');
const search=()=>call('knowledge_search',{datasetId:'d',query:'記憶'}),last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
function sql(file,fn){const db=new DatabaseSync(file);try{return fn(db);}finally{db.close();}}
function rows(file,keep=()=>true){return sql(file,db=>Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(({name})=>[name,db.prepare('SELECT * FROM "'+name+'" ORDER BY rowid').all().filter(keep)])));}
async function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-shared-')),directory=join(root,'state'),workspace=join(root,'workspace');mkdirSync(workspace);writeFileSync(join(workspace,'a.txt'),'記憶 51次completed。\n');
 const faux=fauxProvider({api:'shared-ledger',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
 const config={directory,models,authorize:async()=>({apiKey:'test'}),sources:[],isolatedConversationStorage:true,grant:{id:'shared-main',provider:'faux',model:'faux-1',maxCalls:100,expiresAt:Date.now()+300000},workerGrant:{id:'shared-worker',executable:process.execPath,cwd:root,models:{'gemini-3.8-flash-medium':'agy-google'},maxCalls:100,expiresAt:Date.now()+300000,timeoutMs:1000},approveWorker:()=>true,runWorker:async()=>{throw Error('no external worker');},workspace:{root:workspace,files:['a.txt','output.md'],writablePaths:['output.md'],execution:'trusted-local',checks:[{id:'local',description:'offline check',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:2000}]}};
 const options=id=>({...config,workId:id}),mainFile=join(directory,'main.sqlite'),workerFile=join(directory,'agy.sqlite');
 const b=await openMain(options('B'));faux.setResponses([finish()]);assert.equal((await b.run('b-seed','B history')).state,'answered');await b.close();
 const a=await openMain(options('A'));faux.setResponses([call('knowledge_register',{datasetId:'d',sourceId:'a',path:'a.txt'}),search(),c=>fauxAssistantMessage(last(c).hits[0].text)]);assert.equal((await a.run('seed','A knowledge history')).state,'answered');await a.close();
 const bCall=sql(mainFile,db=>db.prepare('SELECT id FROM calls ORDER BY rowid LIMIT 1').get().id);sql(mainFile,db=>db.prepare("UPDATE calls SET state='unconfirmed' WHERE id=?").run(bCall));
 // Only isolated fixture ledgers are seeded; no live request or worker is sent/reconciled.
 const seedWorker=id=>sql(workerFile,db=>db.prepare('INSERT INTO agy_attempts VALUES (?,?,?,?,?,?,?,?,?,?)').run(id+'-unknown','shared-worker',id+'-fingerprint',id,1,'gemini-3.8-flash-medium','agy-google',null,'unconfirmed',null));seedWorker('B');
 sql(workerFile,db=>db.prepare('INSERT INTO worker_metadata VALUES (?,?)').run('preserved-hold',JSON.stringify({workId:'B',unknown:true})));
 let main;const service=new MainService({inboxFile:join(root,'inbox.sqlite'),openWork:async id=>{main=await openMain(options(id));return main;}});service.inbox.pauseWork('B');t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true});});
 const frozen=()=>({main:rows(mainFile,r=>r.id===bCall||r.key==='host:B'||r.key==='call-binding:'+bCall||String(r.key??'').includes(':B:')),grants:sql(mainFile,db=>db.prepare('SELECT * FROM grants').all()),workers:rows(workerFile),sessions:rows(workerFile+'.sessions.sqlite'),work:rows(join(directory,'work.sqlite'),r=>Object.values(r).some(v=>v==='B'||typeof v==='string'&&v.includes('"workId":"B"'))),paused:service.inbox.isPaused('B')});
 return {workspace,mainFile,bCall,faux,options,seedWorker,frozen,get main(){return main;},async send(id){const item=await service.submit('chat-A',id,'A','Use current knowledge.');await service.waitForIdle();return service.inbox.get(item.id);}};
}
for(const historical of [false,true])test('own worker unknown '+(historical?'historical':'current')+' revision does not block the next input and is never resent',{timeout:20000},async t=>{
 const f=await fixture(t);let a=await openMain(f.options('A'));
 if(historical){await a.amend();await a.close();a=await openMain(f.options('A'));}
 f.seedWorker('A');const workers=f.frozen().workers;
 assert.doesNotThrow(()=>a.assertContinuationSafe());await a.close();
 f.faux.setResponses([search(),c=>fauxAssistantMessage('current')]);
 const r=await f.send('service');assert.equal(r.state,'answered',JSON.stringify(r));
 assert.deepEqual(f.frozen().workers,workers,'the unknown worker row is untouched and nothing is resent');
});
for(const kind of ['main'])for(const historical of [false,true])test('own '+kind+' unknown '+(historical?'historical':'current')+' revision blocks continuation/service before Main input',{timeout:20000},async t=>{
 const f=await fixture(t);let a=await openMain(f.options('A'));
 // Prepare a genuine prior revision before introducing an unknown receipt; never amend to bypass it.
 if(historical){await a.amend();await a.close();a=await openMain(f.options('A'));}
 if(kind==='main'){const id=a.journal.calls().find(c=>a.journal.get('call-binding:'+c.id)?.workId==='A').id;sql(f.mainFile,db=>db.prepare("UPDATE calls SET state='unconfirmed' WHERE id=?").run(id));}else f.seedWorker('A');
 const before=f.frozen(),count=f.faux.state.callCount;assert.throws(()=>a.assertContinuationSafe(),/continuation-needs-reconciliation/);
 if(kind==='main'){f.faux.setResponses([finish()]);assert.equal((await a.run('direct','Do not resend.')).state,'blocked');assert.equal(a.journal.get('input:conversation:A:'+a.binding.revision+':direct'),undefined);}
 writeFileSync(join(f.workspace,'a.txt'),'記憶 changed。\n');await a.close();
 const r=await f.send('service');assert.equal(r.state,'blocked');assert.equal(f.faux.state.callCount,count);assert.equal(f.main.journal.get('input:conversation:A:'+f.main.binding.revision+':'+r.id),undefined);assert.deepEqual(f.frozen(),before);
});
test('direct Main new input ignores unrelated B unknown while retaining shared usage',{timeout:20000},async t=>{
 const f=await fixture(t),before=f.frozen(),a=await openMain(f.options('A'));f.faux.setResponses([finish()]);const count=f.faux.state.callCount;
 assert.equal((await a.run('direct','Current context.')).state,'answered');assert.equal(f.faux.state.callCount,count+1);await a.close();assert.deepEqual(f.frozen(),before);
});
for(const control of ['unattributed-unknown','shared-pending'])test('shared ledger conservative '+control+' remains blocked',{timeout:20000},async t=>{
 const f=await fixture(t);sql(f.mainFile,db=>control==='shared-pending'?db.prepare("UPDATE calls SET state='pending' WHERE id=?").run(f.bCall):db.prepare('DELETE FROM state WHERE key=?').run('call-binding:'+f.bCall));
 const before=f.frozen(),count=f.faux.state.callCount;f.faux.setResponses([finish()]);assert.equal((await f.send('control')).state,'blocked');assert.equal(f.faux.state.callCount,count);assert.deepEqual(f.frozen(),before);
});
