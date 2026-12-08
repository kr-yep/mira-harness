import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {MainService} from '../src/runtime/main/main-service.ts';
import {InputFileStore} from '../src/runtime/knowledge/input-file-store.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
import {DatabaseSync} from 'node:sqlite';
import {handleServiceLine,observeService} from '../scripts/service.mjs';
const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=text=>fauxAssistantMessage(text);
function fixture(t,{authorize,worker=false,runWorker}={}){
 const root=mkdtempSync(join(tmpdir(),'mira-service-withdraw-')),models=createModels(),faux=fauxProvider({api:'withdraw-test',tokensPerSecond:Infinity});models.setProvider(faux.provider);
 let service,auth=0;const policy={maxBytes:65536,allowedExtensions:['.md']};
 const grant={id:'main',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+120000};
 let workerCalls=0;const workerOptions=worker?{workerGrant:{id:'agy',expiresAt:Date.now()+120000,maxCalls:4,executable:process.execPath,cwd:root,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:1000},approveWorker:()=>true,
  runWorker:async()=>{workerCalls++;return runWorker?runWorker():{state:'completed',conversationId:'01234567-89ab-cdef-0123-456789abcdef',response:'PRIVATE WORKER CANDIDATE',numTurns:1,wallMs:1,stdout:'',stderr:'',exitCode:0};}}:{};
 const options={inboxFile:join(root,'service.sqlite'),inputFiles:{directory:root,policy},openWork:(workId,input)=>openMain({directory:root,workId,models,sources:[],...input,
   authorize:async signal=>{auth++;return authorize?authorize(signal):{apiKey:'fixture'};},grant,...workerOptions})};
 const create=()=>{service=new MainService(options);service.inbox.registerConversation('chat','work');};create();
 t.after(async()=>{await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-service-withdraw-'));rmSync(root,{recursive:true,force:true});});
 return {root,models,faux,policy,grant,options,get auth(){return auth;},get workerCalls(){return workerCalls;},get service(){return service;},store:()=>new InputFileStore({directory:root,workId:'work',inbox:service.inbox,policy}),
  upload:()=>service.uploadFile('chat','one',{name:'source.md',dataBase64:Buffer.from('\uFEFFPRIVATE SOURCE VALUE\r\n').toString('base64')}),
  submit:file=>service.submit('chat','one','work','Read the selected source.',undefined,[{uploadId:file.uploadId,sha256:file.sha256}]),
  async reopen(){await service.close();create();}};
}
test('withdrawal closes the old source, preserves user pause and original records, and permits fresh work without old source bytes',async t=>{
 const f=fixture(t),file=await f.upload();f.faux.setResponses([tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),finish('Old sourced answer.')]);
 const item=await f.submit(file);await f.service.waitForIdle();const original=f.service.inbox.get(item.id),calls=(await f.service.status('work')).main.calls;
 const beforeSearch=await f.service.searchConversations('Old sourced answer.');assert.equal(beforeSearch.items[0].match.requestId,item.id);
 await f.service.stopWork('work');const completed=await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-one');assert.equal(completed.state,'completed');
 assert.ok(f.service.inbox.sourceCursor()>beforeSearch.sourceCursor);assert.equal((await f.service.searchConversations('Old sourced answer.')).items.length,0);
 assert.doesNotMatch((await f.service.conversationInput('chat',item.id)).outcome.message,/Old sourced answer/);
 assert.equal((await f.service.status('work')).paused,true);assert.equal((await f.service.status('work')).main.binding.revision,2);assert.equal(f.auth,2);
 assert.deepEqual(f.service.inbox.get(item.id),original);assert.deepEqual((await f.service.status('work')).main.calls,calls);
 assert.throws(()=>f.store().base.readSourceBytes({...file.blob,permittedSourceIds:['file']}));
 await f.reopen();assert.equal((await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-one')).state,'completed');assert.equal(f.auth,2);
 const replay=await f.submit(file);assert.equal(replay.state,'blocked');assert.doesNotMatch(replay.outcome.message,/Old sourced answer/);
 f.faux.setResponses([c=>{assert.doesNotMatch(JSON.stringify(c),/PRIVATE SOURCE VALUE|Old sourced answer/);return finish('New independent answer.');}]);
 f.service.resumeWork('work');const next=await f.service.submit('chat','two','work','A new question without the withdrawn source.',2);await f.service.waitForIdle();
 assert.equal(f.service.inbox.get(next.id).state,'answered');assert.equal(f.auth,3);
});
test('a fresh independent process recovers the pending intent without claiming or dispatching unpaused queued work',async t=>{
 const f=fixture(t),file=await f.upload();const original=f.service.inbox.submit({conversationId:'chat',clientRequestId:'one',binding:{workId:'work',revision:1},message:'Original source question.',attachments:[{uploadId:file.uploadId,sha256:file.sha256}]});
 const plain=f.service.inbox.submit({conversationId:'chat',clientRequestId:'two',binding:{workId:'work',revision:1},message:'Independent queued question.'});
 f.service.inbox.beginFileWithdrawal('chat',file.uploadId,2,'withdraw-one');await f.service.close();
 const code=`import {createModels,fauxProvider} from '@earendil-works/pi-ai';
 import {MainService} from ${JSON.stringify(new URL('../src/runtime/main/main-service.ts',import.meta.url).href)};
 import {openMain} from ${JSON.stringify(new URL('../src/runtime/main/main.ts',import.meta.url).href)};
 import {join} from 'node:path';import assert from 'node:assert/strict';
 const [root,grantJson]=process.argv.slice(1),grant=JSON.parse(grantJson),models=createModels(),faux=fauxProvider({api:'withdraw-test',tokensPerSecond:Infinity});models.setProvider(faux.provider);let auth=0;
 const service=new MainService({inboxFile:join(root,'service.sqlite'),inputFiles:{directory:root,policy:{maxBytes:65536,allowedExtensions:['.md']}},
 openWork:(workId,input)=>openMain({directory:root,workId,models,sources:[],grant,...input,authorize:async()=>{auth++;throw Error('must-not-send');}})});
 try{const result=await service.recover(),state=await service.status('work');await service.waitForIdle();assert.equal(auth,0);assert.equal(faux.state.callCount,0);
 console.log(JSON.stringify({result,auth,calls:state.main.calls.length,paused:state.paused,revision:state.main.binding.revision,inputs:service.inbox.list('work').map(r=>({id:r.id,state:r.state}))}));}finally{await service.close();}`;
 const result=await new Promise((ok,fail)=>{const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,f.root,JSON.stringify(f.grant)],{windowsHide:true});let stdout='',stderr='';
  child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);child.once('error',fail);child.once('close',exit=>{try{if(exit!==0)throw Error(stderr);ok(JSON.parse(stdout));}catch(error){fail(error);}});});
 assert.deepEqual(result.result.fileWithdrawals,{completed:['withdraw-one'],needsInspection:[]});assert.equal(result.auth,0);assert.equal(result.calls,0);assert.equal(result.paused,false);assert.equal(result.revision,2);
 assert.deepEqual(result.inputs,[{id:plain.id,state:'queued'},{id:original.id,state:'queued'}]);
});
test('crash after intent recovers through the authority fence without inference or changing a user pause',async t=>{
 const f=fixture(t),file=await f.upload();await f.service.stopWork('work');const item=await f.submit(file);
 f.service.inbox.beginFileWithdrawal('chat',file.uploadId,2,'withdraw-one');await f.reopen();
 const recovered=await f.service.recover();assert.deepEqual(recovered.fileWithdrawals,{completed:['withdraw-one'],needsInspection:[]});
 assert.equal(f.auth,0);assert.equal(f.service.inbox.isPaused('work'),true);assert.equal(f.service.inbox.get(item.id).state,'queued');
 assert.equal(f.service.inbox.fileDraft('chat',file.uploadId).status,'withdrawn');assert.equal((await f.service.status('work')).main.binding.revision,2);
});
test('crash after authority commit resumes the same withdrawal receipt without a second revision or request',async t=>{
 const f=fixture(t),file=await f.upload();await f.service.stopWork('work');await f.submit(file);
 f.service.inbox.beginFileWithdrawal('chat',file.uploadId,2,'withdraw-one');const authority=new WorkAuthority(join(f.root,'work.sqlite'));
 const proof=authority.fenceInputWithdrawal({workId:'work',revision:1},{operationId:'withdraw-one',uploadId:file.uploadId,sha256:file.sha256});authority.close();
 await f.reopen();assert.deepEqual(await f.service.recoverFileWithdrawals(),{completed:['withdraw-one'],needsInspection:[]});
 assert.deepEqual(f.service.inbox.fileWithdrawal('withdraw-one').proof,{transitionId:proof.transitionId,fromRevision:1,toRevision:2});
 assert.equal((await f.service.status('work')).main.binding.revision,2);assert.equal(f.auth,0);
});
test('failed final tombstone commit leaves a durable gate and recovers already-withdrawn bytes without replay',async t=>{
 const f=fixture(t),file=await f.upload();await f.service.stopWork('work');await f.submit(file);
 const complete=f.service.inbox.completeFileWithdrawal.bind(f.service.inbox);f.service.inbox.completeFileWithdrawal=()=>{throw Error('injected-final-commit-failure');};
 await assert.rejects(f.service.withdrawFile('chat',file.uploadId,2,'withdraw-one'),/injected-final/);f.service.inbox.completeFileWithdrawal=complete;
 assert.equal(f.service.inbox.fileWithdrawal('withdraw-one').state,'pending');assert.equal(f.store().forMain().available(file),false);
 assert.equal(f.store().base.metadata(file.blob.datasetId)[0].status,'withdrawn');await f.reopen();
 assert.deepEqual(await f.service.recoverFileWithdrawals(),{completed:['withdraw-one'],needsInspection:[]});assert.equal(f.auth,0);
 assert.equal((await f.service.status('work')).main.binding.revision,2);
});
test('withdrawal while admission waits cancels before dispatch and keeps the new continuation paused without resending its old phase',async t=>{
 let entered;const started=new Promise(ok=>entered=ok);const f=fixture(t,{authorize:signal=>{entered();return new Promise((_,reject)=>{const stop=()=>reject(Error('admission aborted'));signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop();});}});
 const file=await f.upload(),item=await f.submit(file);await started;f.service.inbox.pauseWork('work');const completed=await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-one');await f.service.waitForIdle();
 assert.equal(completed.state,'completed');assert.equal(f.faux.state.callCount,0);const calls=(await f.service.status('work')).main.calls;
 assert.equal(calls.length,1);assert.equal(calls[0].state,'not-started');assert.equal(f.service.inbox.get(item.id).state,'queued');
 await f.reopen();await f.submit(file);assert.deepEqual((await f.service.status('work')).main.calls,calls);assert.equal(f.auth,1);
});
test('an interrupted source-reading Main resumes the same logical root in a fresh phase and formally asks for the missing source',async t=>{
 let entered,count=0;const ready=new Promise(ok=>entered=ok),f=fixture(t,{authorize:signal=>{
  if(++count===2){entered();return new Promise((_,reject)=>{const abort=()=>reject(Error('stopped before next dispatch'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();});}
  return {apiKey:'fixture'};
 }}),file=await f.upload();let evidence;
 f.faux.setResponses([tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),c=>{
  assert.doesNotMatch(JSON.stringify(c),/PRIVATE SOURCE VALUE/);assert.match(JSON.stringify(c),/Host input-source withdrawal continuation|inputWithdrawal/);
  return tool('input_status',{});
 },c=>{const status=JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
  assert.equal(status.items[0].status,'withdrawn');evidence=status.receiptId;
  return fauxAssistantMessage('Please supply a replacement source to complete the remaining request.');}]);
 const item=await f.submit(file);await ready;f.service.inbox.pauseWork('work');
 const withdrawn=await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-running');assert.equal(withdrawn.state,'completed');
 assert.equal(f.service.inbox.get(item.id).state,'queued');assert.equal(f.service.inbox.isPaused('work'),true);
 assert.equal(f.auth,2);assert.equal(f.faux.state.callCount,1);
 const resolutions=f.service.inbox.fileWithdrawalResolutions('withdraw-running');assert.equal(resolutions[0].disposition,'queued');
 f.service.resumeWork('work');await f.service.waitForIdle();const done=f.service.inbox.get(item.id);
 assert.equal(done.state,'answered');assert.equal(done.binding.revision,1);assert.equal(done.message,item.message);
 assert.equal(f.faux.state.callCount,3);assert.equal(f.auth,4);const before=(await f.service.status('work')).main.calls;
 assert.equal(before.filter(c=>c.state==='not-started').length,1);assert.equal(before.filter(c=>c.state==='completed').length,3);
 await f.reopen();await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-running');await f.submit(file);await f.service.waitForIdle();
 assert.equal(f.auth,4);assert.deepEqual((await f.service.status('work')).main.calls,before);
 assert.deepEqual(f.service.inbox.fileWithdrawalResolutions('withdraw-running'),resolutions);
});
test('source withdrawal with an unknown child resumes the request without the file and never resends the child',async t=>{
 let entered,count=0;const ready=new Promise(ok=>entered=ok),f=fixture(t,{worker:true,
  runWorker:()=>({state:'unconfirmed',reason:'remote outcome unknown',wallMs:1,stdout:'',stderr:'',exitCode:null}),
  authorize:signal=>{if(++count===3){entered();return new Promise((_,reject)=>{const abort=()=>reject(Error('stopped'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();});}return {apiKey:'fixture'};}}),file=await f.upload();
 f.faux.setResponses([tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),tool('start_agent',{agent:'gemini',model:'gemini-3.8-flash-medium',role:'research',brief:'Bounded source analysis.'}),
  fauxAssistantMessage('The file was withdrawn; tell me what to use instead.')]);
 const item=await f.submit(file);await ready;assert.equal(f.workerCalls,1);const withdrawn=await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-unknown');await f.service.waitForIdle();
 // The unknown child no longer blocks the owner's request: it resumes without the withdrawn file.
 assert.equal(withdrawn.state,'completed');assert.equal(f.service.inbox.fileWithdrawalResolutions('withdraw-unknown')[0].disposition,'queued');
 assert.equal(f.service.inbox.get(item.id).state,'answered');
 assert.equal(f.workerCalls,1,'the unknown child is never resent');
 const before=(await f.service.status('work')).main,auth=f.auth;assert.equal(before.workers.filter(w=>w.state==='unconfirmed').length,1);
 await f.reopen();await f.service.recover();await f.service.waitForIdle();assert.equal(f.auth,auth,'reopen sends nothing');assert.equal(f.workerCalls,1);
 assert.deepEqual((await f.service.status('work')).main.calls,before.calls);assert.equal((await f.service.status('work')).main.workers.filter(w=>w.state==='unconfirmed').length,1);
});
test('five service withdrawals of an unstarted successor reuse the durable predecessor stop even without a legacy turn-stopped marker',async t=>{
 let entered,count=0;const ready=new Promise(ok=>entered=ok),f=fixture(t,{authorize:signal=>{
  if(++count===2){entered();return new Promise((_,reject)=>{const abort=()=>reject(Error('admission stopped'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();});}return {apiKey:'fixture'};
 }}),files=[await f.upload()];
 for(let i=1;i<5;i++)files.push(await f.service.uploadFile('chat','extra-'+i,{name:'extra-'+i+'.md',dataBase64:Buffer.from('PRIVATE ADDITIONAL SOURCE '+i).toString('base64')}));
 f.faux.setResponses([tool('input_read',{datasetId:files[0].blob.datasetId,sourceId:'file'}),tool('input_status',{}),c=>{
  const result=JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);assert.equal(result.items.length,5);assert.ok(result.items.every(f=>f.status==='withdrawn'));
  return fauxAssistantMessage('All selected sources are withdrawn; please provide the replacements.');}]);
 const item=await f.service.submit('chat','one','work','Read the selected sources.',1,files.map(f=>({uploadId:f.uploadId,sha256:f.sha256})));await ready;f.service.inbox.pauseWork('work');
 await f.service.withdrawFile('chat',files[0].uploadId,2,'withdraw-many-0');assert.equal(f.service.inbox.get(item.id).state,'queued');await f.reopen();
 // Fault injection confined to this scripted fixture: the new stop receipt must stand
 // on its own when the legacy settled-turn marker is absent. Original calls stay intact.
 const db=new DatabaseSync(join(f.root,'main.sqlite'));db.prepare('DELETE FROM state WHERE key=?').run('turn-stopped:conversation:work:1:'+item.id);db.close();
 for(let i=1;i<5;i++){await f.service.withdrawFile('chat',files[i].uploadId,2,'withdraw-many-'+i);
  assert.equal(f.service.inbox.fileWithdrawalResolutions('withdraw-many-'+i)[0].disposition,'queued');
  assert.equal(f.service.inbox.get(item.id).state,'queued');assert.equal(f.auth,2);assert.equal(f.faux.state.callCount,1);
 }
 assert.equal((await f.service.status('work')).main.binding.revision,6);const before=(await f.service.status('work')).main.calls;
 f.service.resumeWork('work');await f.service.waitForIdle();assert.equal(f.service.inbox.get(item.id).state,'answered');assert.equal(f.faux.state.callCount,3);
 assert.deepEqual((await f.service.status('work')).main.calls.slice(0,before.length),before);
});
for(const cut of ['after-intent','after-fence','after-plan','after-tombstone'])test('unfinished withdrawal recovery '+cut+' retains old calls and executes only the new phase',async t=>{
 const f=fixture(t),file=await f.upload();await f.service.close();const inbox=new ServiceInbox(f.options.inboxFile),store=new InputFileStore({directory:f.root,workId:'work',inbox,policy:f.policy});
 const config={directory:f.root,workId:'work',models:f.models,sources:[],grant:f.grant,inputFiles:store.forMain(),authorize:async()=>({apiKey:'fixture'})};
 let main=await openMain(config);let original,before;
 try{
  original=inbox.submit({conversationId:'chat',clientRequestId:'one',binding:main.binding,message:'Read the selected source.',attachments:[{uploadId:file.uploadId,sha256:file.sha256}]});
  inbox.claimNext('old-withdrawal-owner');main.prepareInput(original.id,1,original.message);
  f.faux.setResponses([tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),fauxAssistantMessage('')]);
  const stopped=await main.run(original.id,original.message);assert.equal(stopped.state,'blocked');assert.equal(stopped.recovery.safeToContinue,true);before=main.status().calls;
  inbox.executorStopped('old-withdrawal-owner');inbox.pauseWork('work');inbox.beginFileWithdrawal('chat',file.uploadId,2,'withdraw-crash');
  if(cut!=='after-intent'){
   const proof=await main.withdrawInputSource({operationId:'withdraw-crash',uploadId:file.uploadId,sha256:file.sha256});
   const {status,revision,...metadata}=inbox.fileDraft('chat',file.uploadId);store.withdraw(metadata,'withdraw-crash');
   if(cut==='after-plan'||cut==='after-tombstone'){
    const resolution=main.planInputWithdrawal(original.id,1,original.message,proof,'inbox-executor-stopped');assert.equal(resolution.disposition,'queued');
    if(cut==='after-tombstone')inbox.completeFileWithdrawal('withdraw-crash',{transitionId:proof.transitionId,fromRevision:proof.fromRevision,toRevision:proof.toRevision},
     [{requestId:original.id,disposition:resolution.disposition,evidenceHash:(await import('../src/runtime/main/main-journal.ts')).digest(resolution)}]);
   }
  }
 }finally{await main.close();inbox.close();}
 await f.reopen();const calls=f.faux.state.callCount;const recovered=await f.service.recover();assert.deepEqual(recovered.needsInspection,[]);
 assert.equal(f.faux.state.callCount,calls);assert.equal(f.auth,0);assert.equal(f.service.inbox.get(original.id).state,'queued');
 assert.equal(f.service.inbox.isPaused('work'),true);assert.equal((await f.service.status('work')).main.binding.revision,2);
 assert.deepEqual((await f.service.status('work')).main.calls,before);
 f.faux.setResponses([c=>{assert.doesNotMatch(JSON.stringify(c),/PRIVATE SOURCE VALUE/);return tool('input_status',{});},c=>{
  const result=JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);assert.equal(result.items[0].status,'withdrawn');
  return fauxAssistantMessage('Please attach the replacement source.');}]);
 f.service.resumeWork('work');await f.service.waitForIdle();assert.equal(f.service.inbox.get(original.id).state,'answered');assert.equal(f.auth,2);
 assert.equal(f.faux.state.callCount,calls+2);const after=(await f.service.status('work')).main.calls;
 assert.deepEqual(after.slice(0,before.length),before);await f.reopen();await f.service.recover();await f.submit(file);await f.service.waitForIdle();assert.equal(f.auth,2);
});
test('new Main cannot recover withdrawn bytes from an old worker response, collect/progress or vendor parent history',async t=>{
 const f=fixture(t,{worker:true}),file=await f.upload();let workerId;
 const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
 f.faux.setResponses([tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),c=>tool('start_agent',{agent:'gemini',model:'gemini-3.8-flash-medium',brief:'Classify only this source: '+last(c).text}),
  c=>tool('collect_agent',{requestId:last(c).requestId,waitMs:1000}),
  c=>{const result=last(c);assert.equal(result.response,'PRIVATE WORKER CANDIDATE');workerId=result.requestId;return finish('Reviewed worker candidate.');}]);
 await f.submit(file);await f.service.waitForIdle();assert.equal(f.workerCalls,1);assert.ok(workerId);
 await f.service.stopWork('work');await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-one');f.service.resumeWork('work');
 const expectDenied=c=>{assert.match(c.messages.findLast(m=>m.role==='toolResult').content[0].text,/worker-source-unavailable/);assert.doesNotMatch(JSON.stringify(c),/PRIVATE WORKER CANDIDATE|PRIVATE SOURCE VALUE/);};
 f.faux.setResponses([tool('read_worker_result',{requestId:workerId}),c=>{expectDenied(c);return tool('collect_agent',{requestId:workerId,waitMs:0});},
  c=>{expectDenied(c);return tool('read_agent_file',{requestId:workerId,path:'note.md'});},c=>{expectDenied(c);return tool('message_agent',{requestId:workerId,brief:'Continue old history.'});},
  c=>{expectDenied(c);return finish('Old source-derived worker data is unavailable.');}]);
 const next=await f.service.submit('chat','two','work','Can any old worker content be read after withdrawal?',2);await f.service.waitForIdle();
 assert.equal(f.service.inbox.get(next.id).state,'answered');assert.equal(f.workerCalls,1);const workerStatus=(await f.service.status('work')).main.workers;
 assert.equal(workerStatus.length,1);assert.equal(workerStatus[0].state,'completed');
});
test('a never-sent queued original request resumes with verified unavailable source status and Main closes with a precise missing-source question',async t=>{
 const f=fixture(t),file=await f.upload();await f.service.stopWork('work');const original=await f.submit(file);
 await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-one');assert.equal(f.auth,0);assert.equal(f.service.inbox.get(original.id).state,'queued');
 const contexts=[];f.faux.setResponses([c=>{contexts.push(JSON.stringify(c));assert.match(JSON.stringify(c),/withdrawn|remaining task/);return tool('input_status',{requestId:original.id});},
  c=>{contexts.push(JSON.stringify(c));const status=JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
   assert.equal(status.items[0].status,'withdrawn');assert.equal(status.items[0].sha256,file.sha256);assert.equal(status.items[0].submittedRevision,1);
   return fauxAssistantMessage('The selected source was withdrawn. Please attach the current source to complete the original reading task.');}]);
 f.service.resumeWork('work');await f.service.waitForIdle();const delivered=f.service.inbox.get(original.id);
 assert.equal(delivered.state,'answered');assert.equal(delivered.binding.revision,1);assert.equal(delivered.message,original.message);
 assert.equal(f.auth,2);assert.doesNotMatch(contexts.join('\n'),/PRIVATE SOURCE VALUE/);const before=(await f.service.status('work')).main.calls;
 await f.reopen();const replay=await f.submit(file);assert.equal(replay.state,'answered');assert.deepEqual((await f.service.status('work')).main.calls,before);assert.equal(f.auth,2);
});
test('presentation filters old outcomes and replay events without rewriting private records or inferring',async t=>{
 const f=fixture(t),file=await f.upload();f.faux.setResponses([finish('SOURCE-DERIVED PRIVATE ANSWER')]);const original=await f.submit(file);await f.service.waitForIdle();
 const before=f.service.inbox.get(original.id),oldEvents=f.service.inbox.events('chat'),cursor=oldEvents.at(-1).sequence,calls=f.auth;
 assert.match(JSON.stringify(await f.service.inputs('work')),/SOURCE-DERIVED PRIVATE ANSWER/);
 await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-one');
 assert.deepEqual(f.service.inbox.get(original.id),before);assert.deepEqual(f.service.inbox.events('chat').slice(0,oldEvents.length),oldEvents);
 assert.doesNotMatch(JSON.stringify(await f.service.inputs('work')),/SOURCE-DERIVED PRIVATE ANSWER/);
 assert.doesNotMatch(JSON.stringify(await f.service.events('chat',0)),/SOURCE-DERIVED PRIVATE ANSWER/);
 const updates=await f.service.events('chat',cursor);assert.equal(updates.length,1);assert.equal(updates[0].kind,'source-invalidated');assert.equal(updates[0].data.state,'blocked');
 assert.equal(f.auth,calls);await f.reopen();assert.doesNotMatch(JSON.stringify(await f.service.events('chat',0)),/SOURCE-DERIVED PRIVATE ANSWER/);assert.equal(f.auth,calls);
});
test('service CLI history and event replay use current source views instead of retired raw answers',async t=>{
 const f=fixture(t),file=await f.upload();f.faux.setResponses([finish('PRIVATE RETIRED CLI ANSWER')]);const item=await f.submit(file);await f.service.waitForIdle();
 const raw=f.service.inbox.get(item.id);await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-cli');
 const output=[],session={service:f.service,workId:'work',conversationId:'chat',cursor:0,output:text=>output.push(text)},unsubscribe=observeService(session);
 await session.eventView;await handleServiceLine(session,'/history');unsubscribe();
 assert.doesNotMatch(output.join('\n'),/PRIVATE RETIRED CLI ANSWER/);assert.match(output.join('\n'),/用到的檔案已經撤回/);
 assert.deepEqual(f.service.inbox.get(item.id),raw);assert.equal(f.auth,1);assert.equal(f.faux.state.callCount,1);
});
