import {test,assert,mkdtempSync,writeFileSync,readFileSync,rmSync,join,resolve,sep,tmpdir,createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentTools,openMain,OpenRouterBudget,digest,artifactHash,call,finish,lastResult,setup} from './main.shared.mjs';

test('large old result bodies do not force a history replay or disappear from their original receipts',async t=>{
 const old='ARCHIVED_RESULT_BODY:'+ '舊成果'.repeat(4500);
 const f=await setup(t,Array.from({length:4},()=>finish(old)));
 for(let i=0;i<4;i++)await f.main.run('old'+i,'Keep constraint '+i+'.');
 await f.main.amend();await f.reopen();
 assert.equal(f.main.status().historyRecovery,null);assert.equal(f.main.status().continuity.archivedReplies,4);
 f.faux.setResponses([c=>{
  const text=JSON.stringify(c);assert.doesNotMatch(text,/ARCHIVED_RESULT_BODY/);
  for(let i=0;i<4;i++)assert.ok(text.includes('Keep constraint '+i+'.'));
  return finish('Current corrected result.');
 }]);
 assert.equal((await f.main.run('new','Use the current sources; keep all four constraints.')).message,'Current corrected result.');
 for(let i=0;i<4;i++)assert.equal(f.main.receipt('old'+i,1).outcome.message,old);
 assert.equal(f.faux.state.callCount,5);
});
