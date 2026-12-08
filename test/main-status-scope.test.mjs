import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {DatabaseSync} from 'node:sqlite';
import {createModels,fauxProvider} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';

const statusCases=[
 {name:'foreign attributed unknown',state:'unconfirmed',owner:'other',blocked:false},
 {name:'own current revision unknown',state:'unconfirmed',owner:'work',blocked:true},
 {name:'own older revision unknown',state:'unconfirmed',owner:'work',older:true,blocked:true},
 {name:'legacy missing owner unknown',state:'unconfirmed',blocked:true},
 {name:'legacy empty owner unknown',state:'unconfirmed',owner:'',blocked:true},
 {name:'foreign pending',state:'pending',owner:'other',blocked:true},
 {name:'shared unattributed pending',state:'pending',blocked:true}
];
for(const scenario of statusCases)test('openMain.status scope survives close/reopen: '+scenario.name,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mira-main-status-'));
 const faux=fauxProvider({api:'main-status-scope-test',tokensPerSecond:Infinity});
 faux.setResponses([]);
 const models=createModels();models.setProvider(faux.provider);
 const options={directory,workId:'work',models,authorize:async()=>({apiKey:'offline-fixture'}),sources:[],
  grant:{id:'status-scope',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:8}};
 let main;
 t.after(async()=>{try{if(main)await main.close();}finally{rmSync(directory,{recursive:true,force:true});}});
 main=await openMain(options);
 if(scenario.older){
  await main.amend();await main.close();main=await openMain(options);
  assert.equal(main.status().binding.revision,2);
 }
 const db=new DatabaseSync(join(directory,'main.sqlite'));
 try{
  const insert=db.prepare('INSERT INTO calls VALUES (?,?,?,?,NULL)');
  insert.run('seed',options.grant.id,'seed-hash',scenario.state);
  insert.run('completed-history',options.grant.id,'completed-hash','completed');
  if(scenario.owner!==undefined)db.prepare('INSERT INTO state VALUES (?,?)').run('call-binding:seed',
   JSON.stringify({workId:scenario.owner,revision:1}));
 }finally{db.close();}
 const before=main.status().calls;
 assert.deepEqual(before.map(row=>({id:row.id,state:row.state})).sort((a,b)=>a.id.localeCompare(b.id)),
  [{id:'completed-history',state:'completed'},{id:'seed',state:scenario.state}]);
 for(let pass=0;pass<2;pass++){
  const status=main.status();
  assert.ok(Array.isArray(status.unresolvedCalls),'Main.status must expose the authoritative array');
  assert.deepEqual(status.unresolvedCalls.map(row=>row.id),scenario.blocked?['seed']:[]);
  assert.deepEqual(status.unresolvedCalls,scenario.blocked?before.filter(row=>row.id==='seed'):[]);
  assert.deepEqual(status.calls,before,'complete call history must remain unchanged, including foreign unknowns');
  assert.equal(status.binding.revision,scenario.older?2:1);
  if(pass===0){await main.close();main=await openMain(options);}
 }
 assert.equal(faux.state.callCount,0,'status and reopen must never send a model request');
});

test('Main unresolvedCalls scope: pending shared, own/legacy unconfirmed, other-work unknown not blocking',async t=>{
 const d=mkdtempSync(join(tmpdir(),'mira-status-scope-'));
 const grant={id:'g',provider:'p',model:'m',expiresAt:Date.now()+60000,maxCalls:10};
 const journal=new MainJournal(join(d,'main.sqlite'),grant,()=>Date.now(),'m');
 t.after(()=>{journal.close();rmSync(d,{recursive:true,force:true});});
 const insert=(id,state,binding=undefined)=>{
  journal['db'].prepare('INSERT INTO calls VALUES (?,?,?,?,NULL)').run(id,grant.id,`h-${id}`,state);
  if(binding!==undefined)journal.fixed('call-binding:'+id,binding);
 };
 insert('pending-other','pending',{workId:'other',revision:1});
 insert('pending-unattributed','pending');
 insert('own-old','unconfirmed',{workId:'w1',revision:1});
 insert('legacy-missing','unconfirmed');
 insert('legacy-empty','unconfirmed',{workId:''});
 insert('other-unconfirmed','unconfirmed',{workId:'other',revision:1});
 insert('own-completed','completed',{workId:'w1',revision:1});
 const history=journal.calls();
 assert.deepEqual(journal.unresolvedCalls('w1').map(r=>r.id).sort(),['legacy-empty','legacy-missing','own-old','pending-other','pending-unattributed']);
 assert.deepEqual(journal.calls(),history);
 assert.ok(history.some(r=>r.id==='other-unconfirmed'&&r.state==='unconfirmed'));
});
