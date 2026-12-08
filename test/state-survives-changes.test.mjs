import {test,assert,setup,finish,writeFileSync} from './main.shared.mjs';

// Settings, source text and the grant label change between two runs on the same state directory.
// The second run must open, keep the first run's reply in the model's context and answer.
test('a state directory opens and continues after the settings, grant and source text changed',async t=>{
 const seen=[];
 const f=await setup(t,[finish('REPLY-ONE')]);
 const first=await f.main.run('one','FIRST-QUESTION');
 assert.equal(first.state,'answered');assert.equal(first.message,'REPLY-ONE');
 const before=f.main.binding.revision;
 await f.main.close();

 writeFileSync(f.source,'current requirement: blue (edited after the first run)');
 f.options.grant={...f.options.grant,id:'another-grant-label',maxCalls:12};
 f.options.thinking='low';
 f.options.sources=[{...f.options.sources[0],description:'A different description of the same source'}];
 f.faux.setResponses([c=>{seen.push(JSON.stringify(c));return finish('REPLY-TWO');}]);
 await f.reopen();

 assert.equal(f.main.binding.revision,before,'no new revision was forced');
 const second=await f.main.run('two','SECOND-QUESTION');
 assert.equal(second.state,'answered',JSON.stringify(second));assert.equal(second.message,'REPLY-TWO');
 assert.equal(seen.length,1);
 assert.match(seen[0],/FIRST-QUESTION/);assert.match(seen[0],/REPLY-ONE/);assert.match(seen[0],/SECOND-QUESTION/);
});

test('the first request is still answered from stored state after a reopen with changed settings',async t=>{
 const f=await setup(t,[finish('REPLY-ONE')]);
 const first=await f.main.run('one','FIRST-QUESTION');
 await f.main.close();
 f.options.grant={...f.options.grant,id:'renamed'};
 await f.reopen();
 assert.deepEqual(await f.main.run('one','FIRST-QUESTION'),first,'a repeated request returns the stored answer without a new model call');
 assert.equal(f.faux.state.callCount,1);
});
