import test from 'node:test';
import assert from 'node:assert/strict';
import {createOpenRouterHostWorker} from '../src/runtime/delegation/openrouter-host.ts';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,unlinkSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';

const config=()=>({grant:{id:'or-daily',expiresAt:Date.now()+60000,maxCalls:20,window:'utc-day',maxConcurrent:2,
  timeoutMs:1000,routes:{chosen:{modelId:'test/model',upstream:'test',maxOutputTokens:100,maxRequestMicros:10000}}},
  billing:{creditsOnly:true,evidence:'host-account-billing-review'}});

test('host loader is inert, detaches config and uses only scoped host authentication on dispatch',async()=>{
 const supplied=config();let calls=0;const controller=new AbortController();
 const connection=createOpenRouterHostWorker(supplied,{piCli:'host-pi',approvePacket:()=>false,
   credentialReader:async(path,signal)=>{calls++;assert.equal(path,'host-pi');assert.equal(signal,controller.signal);return 'fake-secret';}});
 assert.equal(calls,0);supplied.grant.routes.chosen.modelId='wrong/model';supplied.billing.creditsOnly=false;
 assert.equal(connection.grant.routes.chosen.modelId,'test/model');
 assert.deepEqual(await connection.options.authorize(controller.signal),{apiKey:'fake-secret',creditsOnly:true});
 assert.equal(calls,1);assert.equal(connection.options.approvePacket({},{}),false);
 assert.ok(!JSON.stringify(connection).includes('fake-secret'));
});
test('missing billing facts fail closed; auth is never queried merely to load config',()=>{
 for(const patch of [{creditsOnly:false,evidence:'reference'},{creditsOnly:true,evidence:''},undefined]){
   assert.throws(()=>createOpenRouterHostWorker({...config(),billing:patch},{piCli:'host-pi',approvePacket:()=>true}),/invalid-openrouter-host-config/);
 }
});
test('cancelled authentication and malformed credential never return a usable auth envelope',async()=>{
 const controller=new AbortController();controller.abort();let calls=0;
 const cancelled=createOpenRouterHostWorker(config(),{piCli:'host-pi',approvePacket:()=>true,
   credentialReader:async()=>{calls++;return 'secret';}});
 await assert.rejects(cancelled.options.authorize(controller.signal));assert.equal(calls,0);
 const malformed=createOpenRouterHostWorker(config(),{piCli:'host-pi',approvePacket:()=>true,credentialReader:async()=> 'secret\nheader'});
 await assert.rejects(malformed.options.authorize(new AbortController().signal),/credential-unavailable/);
});
test('free-only mode needs no credits-only assertion and cannot authorize paid routes',async()=>{
 const supplied=config();supplied.billing={mode:'zero-priced-only',evidence:'fixed-zero-endpoint-policy'};
 assert.throws(()=>createOpenRouterHostWorker(supplied,{piCli:'host-pi',approvePacket:()=>true}),/requires-free-routes/);
 supplied.grant.routes.chosen.modelId+=':free';supplied.grant.routes.chosen.maxRequestMicros=0;
 const connection=createOpenRouterHostWorker(supplied,{piCli:'host-pi',approvePacket:()=>true,credentialReader:async()=> 'fake-secret'});
 assert.equal((await connection.options.authorize(new AbortController().signal)).creditsOnly,false);
});
test('availability file is dynamic, missing/malformed stays blocked, and only explicit available observation permits use',t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-or-availability-')),file=join(root,'availability.json'),workspace=join(root,'workspace');mkdirSync(workspace);
 t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-or-availability-'));rmSync(root,{recursive:true,force:true});});
 let now=1000;const conn=createOpenRouterHostWorker({...config(),availabilityFile:file},{piCli:'host-pi',approvePacket:()=>true,workspaceRoots:[workspace],now:()=>now});
 const read=conn.options.availability;assert.equal(read().state,'blocked');
 writeFileSync(file,JSON.stringify({state:'blocked',reason:'account-data-policy',evidence:'http404-reference',observedAt:1000}));
 assert.equal(read().reason,'account-data-policy');now+=86400000;assert.equal(read().state,'blocked');
 writeFileSync(file,JSON.stringify({state:'available',reason:'host-verified',evidence:'explicit-account-fix-reference',observedAt:now}));
 assert.equal(read().state,'available');
 writeFileSync(file,JSON.stringify({state:'available',reason:'untrusted arbitrary SECRET',evidence:'fake',observedAt:now}));
 assert.equal(read().reason,'availability-unverified');assert.ok(!JSON.stringify(read()).includes('SECRET'));
 unlinkSync(file);assert.equal(read().state,'blocked');
 assert.throws(()=>createOpenRouterHostWorker({...config(),availabilityFile:join(workspace,'state.json')},{piCli:'host-pi',approvePacket:()=>true,workspaceRoots:[workspace]}),/outside-workspace/);
});
