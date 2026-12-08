import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
test('actual dispatch survives reopen, legacy metadata loss, amendment and unknown revision',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-identity-'));
 const faux=fauxProvider({api:'identity-test',tokensPerSecond:Infinity});
 faux.setResponses([call('start_agent',{agent:'gemini',model:'gemini-3.8-flash-medium',brief:'offline task',role:'analysis'}),
  c=>call('collect_agent',{requestId:JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text).requestId,waitMs:1000}),fauxAssistantMessage('done')]);
 const models=createModels();models.setProvider(faux.provider);let calls=0;
 const options={directory:dir,workId:'identity',models,sources:[],authorize:async()=>({apiKey:'offline'}),grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:5},workerGrant:{id:'worker',expiresAt:Date.now()+60000,maxCalls:5,executable:process.execPath,cwd:dir,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:1000},approveWorker:()=>true,runWorker:async()=>{calls++;return {state:'completed',response:'candidate',reportedModel:'provider-different',numTurns:1,wallMs:1,stdout:'PRIVATE_OUTPUT',stderr:'PRIVATE_ERROR',exitCode:0};}};
 let main=await openMain(options);t.after(async()=>{await main.close();rmSync(dir,{recursive:true,force:true});});
 await main.run('request','offline identity task');const worker=main.status().workers[0];
 const keys=['route','requestedModel','reportedModel','role','thinking','revision','historical'];
 assert.deepEqual(Object.fromEntries(keys.map(k=>[k,worker[k]])),{route:'agy',requestedModel:'gemini-3.8-flash-medium',reportedModel:'provider-different',role:'analysis',thinking:null,revision:1,historical:false});
 assert.doesNotMatch(JSON.stringify(worker),/PRIVATE_OUTPUT|PRIVATE_ERROR|candidate/);
 await main.close();main=await openMain(options);assert.equal(main.status().workers[0].reportedModel,'provider-different');
 const db=new DatabaseSync(join(dir,'agy.sqlite'));try{
 db.prepare('DELETE FROM worker_metadata').run();const row=db.prepare('SELECT result FROM agy_attempts WHERE id=?').get(worker.id);const result=JSON.parse(row.result);delete result.reportedModel;db.prepare('UPDATE agy_attempts SET result=? WHERE id=?').run(JSON.stringify(result),worker.id);
 db.prepare('INSERT INTO agy_attempts(id,grantId,fingerprint,workId,revision,model,pool,parent,state,result) VALUES(?,?,?,?,?,?,?,?,?,?)').run('other','worker','other-fp','other-work',1,'other-model','google',null,'completed',null);
 }finally{db.close();}
 const legacy=main.status().workers;assert.equal(legacy.length,1);assert.equal(legacy[0].requestedModel,'gemini-3.8-flash-medium');assert.equal(legacy[0].reportedModel,null);assert.equal(legacy[0].role,null);assert.equal(legacy[0].thinking,null);
 await main.amend();await main.close();main=await openMain(options);
 const historical=main.status().workers;assert.equal(main.status().binding.revision,2);assert.equal(historical.length,1);assert.equal(historical[0].id,worker.id);assert.equal(historical[0].revision,1);assert.equal(historical[0].historical,true);assert.equal(historical[0].state,'completed');assert.ok(!('progress' in historical[0]));
 const unknownDb=new DatabaseSync(join(dir,'agy.sqlite'));try{unknownDb.prepare('UPDATE agy_attempts SET revision=0 WHERE id=?').run(worker.id);}finally{unknownDb.close();}
 const unknown=main.status().workers[0];assert.equal(unknown.id,worker.id);assert.equal(unknown.revision,null);assert.equal(unknown.historical,null);assert.equal(calls,1);assert.equal(faux.state.callCount,3);
});

test('stored attempts of the removed start_pi route stay in the database and do not stop Main from opening',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-old-pi-'));
 const models=createModels(),faux=fauxProvider({api:'old-pi-test',tokensPerSecond:Infinity});faux.setResponses([fauxAssistantMessage('done')]);models.setProvider(faux.provider);
 const options={directory:dir,workId:'identity',models,sources:[],authorize:async()=>({apiKey:'offline'}),grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:5},
  workerGrant:{id:'worker',expiresAt:Date.now()+60000,maxCalls:5,executable:process.execPath,cwd:dir,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:1000},approveWorker:()=>true,
  piWorkerGrant:{id:'old-pi',models:{'gpt-6-sol':['high']},maxCalls:5,expiresAt:Date.now()+60000}};
 let main=await openMain(options);await main.run('request','first');await main.close();
 const db=new DatabaseSync(join(dir,'agy.sqlite'));try{
  db.prepare('INSERT INTO agy_attempts(id,grantId,fingerprint,workId,revision,model,pool,parent,state,result) VALUES(?,?,?,?,?,?,?,?,?,?)').run('pi-old','old-pi','old-fp','identity',1,'gpt-6-sol','openai-codex',null,'completed',JSON.stringify({state:'completed',response:'OLD',wallMs:1,stdout:'',stderr:'',exitCode:null}));
 }finally{db.close();}
 main=await openMain(options);t.after(async()=>{await main.close();rmSync(dir,{recursive:true,force:true});});
 assert.ok(!main.status().workers.some(w=>w.id==='pi-old'));assert.equal(main.status().resources.workers.pi,undefined);
 await main.close();main=await openMain(options);
 const after=new DatabaseSync(join(dir,'agy.sqlite'));try{assert.equal(after.prepare('SELECT state FROM agy_attempts WHERE id=?').get('pi-old').state,'completed');}finally{after.close();}
});
