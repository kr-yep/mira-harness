import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {mkdtempSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChildAgentSession,adaptiveStallWindow,adaptiveReviewDeadline,CLAUDE_REVIEWER_SYSTEM,childTools} from '../src/runtime/delegation/child-agent-session.ts';
import {gapSeries,reviewSeries} from '../src/runtime/delegation/agent-workers.ts';

// A fake child: records spawn args and stdin lines; `script(line, emit)` answers each stdin line.
function fakeSpawn(script){
  const spawned=[];
  const spawnChild=(file,args,options)=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.pid=4242;child.exitCode=null;
    const lines=[];
    child.stdin=new Writable({write(chunk,_e,cb){for(const l of String(chunk).split('\n').filter(Boolean)){lines.push(JSON.parse(l));
      script(JSON.parse(l),ev=>child.stdout.write(JSON.stringify(ev)+'\n'),child);}cb();}});
    child.kill=()=>{child.emit('close',null,'SIGKILL');return true;};
    spawned.push({file,args,options,lines,child});queueMicrotask(()=>child.emit('spawn'));return child;
  };
  return {spawned,spawnChild};
}
const local={terminate:(child,done)=>{child.exitCode=1;child.emit('close',1,null);done(null);},waitMs:50};
const base=kind=>({kind,executable:'C:/bin/node.exe',prefixArgs:kind==='pi'?['C:/pi/cli.js']:[],cwd:'C:/work/candidate',
  stateDir:mkdtempSync(join(tmpdir(),'child-')),maximumTimeoutMs:60000,stallWindowMs:5000});

const piTurn=(text,usage={input:100,output:20,cacheRead:900,cacheWrite:0,totalTokens:1020,cost:{total:0.01}})=>(msg,emit)=>{
  if(msg.type==='set_auto_retry')emit({id:msg.id,type:'response',command:'set_auto_retry',success:true});
  if(msg.type!=='prompt')return;
  emit({id:msg.id,type:'response',command:'prompt',success:true});
  emit({type:'agent_start'});
  emit({type:'tool_execution_start',toolName:'edit'});emit({type:'tool_execution_end',toolName:'edit',isError:false});
  emit({type:'message_end',message:{role:'assistant',provider:'openai-codex',model:'gpt-6.1-sol',stopReason:'stop',usage,content:[{type:'text',text}]}});
  emit({type:'agent_end',messages:[]});
};

test('pi rpc child: restricted tools, no retry, cumulative usage and turns across follow-ups',async()=>{
  const {spawned,spawnChild}=fakeSpawn(piTurn('done'));const events=[];
  const s=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol',thinking:'medium',onEvent:e=>events.push(e)},spawnChild,local);
  const r1=await s.turn({prompt:'fix it',timeoutMs:10000});
  assert.equal(r1.state,'completed');assert.equal(r1.response,'done');assert.equal(r1.numTurns,1);
  assert.equal(r1.usage.input_tokens,100);assert.equal(r1.usage.cache_read_tokens,900);assert.equal(r1.reportedModel,'openai-codex/gpt-6.1-sol');
  const args=spawned[0].args;
  assert.deepEqual(args.slice(0,5),['C:/pi/cli.js','--mode','rpc','--model','openai-codex/gpt-6.1-sol:medium']);
  assert.equal(args[args.indexOf('--tools')+1],childTools.pi);assert.ok(!childTools.pi.includes('bash'));
  for(const flag of ['--no-extensions','--no-skills','--no-mcp','--no-context-files','--no-approve'])assert.ok(args.includes(flag),flag);
  assert.deepEqual(spawned[0].lines[0],{id:'cfg-retry',type:'set_auto_retry',enabled:false});
  const r2=await s.turn({prompt:'check failed: repair',timeoutMs:10000});
  assert.equal(spawned.length,1,'same process serves the follow-up');assert.equal(r2.numTurns,2);assert.equal(r2.usage.input_tokens,200);
  assert.equal(r2.conversationId,r1.conversationId);
  // A new process for the same conversation continues the host ledger.
  const {spawnChild:again}=fakeSpawn(piTurn('again'));
  const s2=new ChildAgentSession({...base('pi'),stateDir:s.o.stateDir,model:'openai-codex/gpt-6.1-sol',conversationId:r1.conversationId},again,local);
  const r3=await s2.turn({prompt:'more',timeoutMs:10000});assert.equal(r3.numTurns,3);assert.equal(r3.usage.input_tokens,300);
  assert.ok(events.some(e=>e.event==='tool'&&e.name==='edit'));assert.ok(r1.liveness.events>=5);
});

test('pi child reporting another model, an error stop, or a rejected prompt fails closed',async()=>{
  for(const [script,reason] of [
    [(m,emit)=>{if(m.type!=='prompt')return;emit({type:'message_end',message:{role:'assistant',provider:'openrouter',model:'x',stopReason:'stop',usage:{},content:[{type:'text',text:'hi'}]}});},'model-mismatch'],
    [(m,emit)=>{if(m.type!=='prompt')return;emit({type:'message_end',message:{role:'assistant',provider:'openai-codex',model:'gpt-6.1-sol',stopReason:'error',errorMessage:'boom',usage:{},content:[]}});},'child-error'],
    [(m,emit)=>{if(m.type==='prompt')emit({id:m.id,type:'response',command:'prompt',success:false,error:'no'});},'prompt-rejected'],
    [(m,emit)=>{if(m.type!=='prompt')return;emit({type:'agent_end',messages:[]});},'incomplete-result'],
  ]){
    const {spawnChild}=fakeSpawn(script);
    const s=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol'},spawnChild,local);
    const r=await s.turn({prompt:'go',timeoutMs:10000});
    assert.equal(r.state,'unconfirmed');assert.equal(r.reason,reason);assert.equal(s.available,false);
  }
});

test('a silent child is stopped by the stall window, an active one is not',async()=>{
  const {spawnChild}=fakeSpawn(()=>{});
  const s=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol',stallWindowMs:1000},spawnChild,local);
  const t0=Date.now();const r=await s.turn({prompt:'go',timeoutMs:30000});
  assert.equal(r.reason,'stalled');assert.ok(Date.now()-t0<5000);assert.equal(r.liveness.stallWindowMs,1000);
  // Events every 400 ms keep a 1 s window alive for 2.4 s.
  const {spawnChild:chatty}=fakeSpawn((m,emit)=>{if(m.type!=='prompt')return;let n=0;
    const tick=setInterval(()=>{if(++n<6)emit({type:'message_update',usage:{}});else{clearInterval(tick);piTurn('ok')(m,emit);}},400);});
  const s2=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol',stallWindowMs:1000},chatty,local);
  const r2=await s2.turn({prompt:'go',timeoutMs:30000});assert.equal(r2.state,'completed');assert.ok(r2.liveness.maxGapMs>=300);
});

test('claude stream-json child: hooks off, no MCP, no Bash, exact model and one successful result',async()=>{
  let sessionId;
  const {spawned,spawnChild}=fakeSpawn((m,emit)=>{
    if(m.type!=='user')return;
    emit({type:'system',subtype:'init',session_id:sessionId,model:'claude-opus-5-5'});
    emit({type:'stream_event',event:{type:'content_block_delta'}});
    emit({type:'assistant',message:{model:'claude-opus-5-5',content:[{type:'tool_use',name:'Edit'}]}});
    emit({type:'result',subtype:'success',is_error:false,result:'patched',session_id:sessionId,num_turns:3,total_cost_usd:0.2,
      modelUsage:{'claude-opus-5-5':{}},usage:{input_tokens:10,output_tokens:5,cache_read_input_tokens:1000,cache_creation_input_tokens:50}});
  });
  const s=new ChildAgentSession({...base('claude'),executable:'C:/bin/claude.exe',model:'claude-opus-5-5',thinking:'high'},
    (file,args,o)=>{sessionId=args[args.indexOf('--session-id')+1];return spawnChild(file,args,o);},local);
  const r=await s.turn({prompt:'do',timeoutMs:10000});
  assert.equal(r.state,'completed');assert.equal(r.response,'patched');assert.equal(r.conversationId,sessionId);
  assert.equal(r.usage.total_tokens,1065);assert.equal(r.actualCostUsd,0.2);assert.equal(r.numTurns,1);
  const args=spawned[0].args;
  assert.equal(args[args.indexOf('--tools')+1],childTools.claude);assert.ok(!childTools.claude.includes('Bash'));
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings')+1]),{disableAllHooks:true,switchModelsOnFlag:false,availableModels:['claude-opus-5-5'],fallbackModel:[]});assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args[args.indexOf('--effort')+1],'high');
  assert.deepEqual(spawned[0].lines[0],{type:'user',message:{role:'user',content:'do'}});
  const ledger=JSON.parse(readFileSync(join(s.o.stateDir,sessionId+'.usage.json'),'utf8'));assert.equal(ledger.turns,1);
});

test('claude child with an error result, a foreign session or a duplicate result fails closed',async()=>{
  for(const [make,reason] of [
    [id=>[{type:'result',subtype:'error_max_turns',is_error:true,session_id:id}],'incomplete-result'],
    [id=>[{type:'system',subtype:'init',session_id:'00000000-0000-0000-0000-000000000000',model:'claude-opus-5-5'}],'conversation-mismatch'],
    [id=>[{type:'system',subtype:'init',session_id:id,model:'claude-sonnet-5-5'}],'model-mismatch'],
    [id=>{const ok={type:'result',subtype:'success',is_error:false,result:'x',session_id:id,usage:{input_tokens:1,output_tokens:1}};return [{type:'system',subtype:'init',session_id:id,model:'claude-opus-5-5'},ok,ok];},'duplicate-result'],
  ]){
    let id;const {spawnChild}=fakeSpawn((m,emit)=>{if(m.type==='user')for(const e of make(id))emit(e);});
    const s=new ChildAgentSession({...base('claude'),executable:'C:/bin/claude.exe',model:'claude-opus-5-5'},
      (f,a,o)=>{id=a[a.indexOf('--session-id')+1];return spawnChild(f,a,o);},local);
    const r=await s.turn({prompt:'do',timeoutMs:10000});assert.equal(r.state,'unconfirmed',reason);assert.equal(r.reason,reason);
  }
});

test('native Claude rejects missing identity and later model substitution; persistent follow-ups retain verified identity',async()=>{
  for(const phase of ['missing-init-model','missing-init','assistant','result','persistent']){
    let id,turn=0;
    const {spawnChild}=fakeSpawn((m,emit)=>{
      if(m.type!=='user')return;turn++;
      if(phase!=='missing-init'&&turn===1)emit({type:'system',subtype:'init',session_id:id,
        ...(phase==='missing-init-model'?{}:{model:'claude-opus-5-5'})});
      if(phase==='assistant')emit({type:'assistant',message:{model:'claude-sonnet-5-5',content:[]}});
      emit({type:'result',subtype:'success',is_error:false,result:'ok',session_id:id,usage:{input_tokens:1,output_tokens:1},
        modelUsage:phase==='result'?{'claude-opus-5-5':{},'claude-sonnet-5-5':{}}:{'claude-opus-5-5':{}}});
    });
    const s=new ChildAgentSession({...base('claude'),executable:'C:/bin/claude.exe',model:'claude-opus-5-5'},
      (f,a,o)=>{id=a[a.indexOf('--session-id')+1];return spawnChild(f,a,o);},local);
    try{
      const r=await s.turn({prompt:'do',timeoutMs:10000});
      if(phase==='persistent'){
        assert.equal(r.state,'completed');const next=await s.turn({prompt:'continue',timeoutMs:10000});
        assert.equal(next.state,'completed');assert.equal(next.reportedModel,'claude-opus-5-5');
      }else{assert.equal(r.state,'unconfirmed',phase);assert.equal(r.reason,phase==='missing-init'?'model-unverified':'model-mismatch');}
    }finally{await s.close();}
  }
});

test('idle child close preserves a transport fault received before process-close confirmation',async()=>{
  const faults=[],fake=fakeSpawn(piTurn('completed draft'));
  const draining={waitMs:1000,terminate:(child,done)=>queueMicrotask(()=>{
    child.stdout.write('invalid-ndjson-during-drain\n');
    child.exitCode=0;child.emit('close',0,null);done(null);
  })};
  const session=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol',onFault:reason=>faults.push(reason)},fake.spawnChild,draining);
  const result=await session.turn({prompt:'draft',timeoutMs:10000});assert.equal(result.state,'completed');
  const stopped=await session.close();assert.equal(stopped.state,'stopped');
  assert.deepEqual(faults,['invalid-ndjson'],'close intent must not certify the completed turn before child close');
});

test('a native Claude reviewer child reads no setting source and runs under its own tool-less system prompt',async()=>{
  // Real run 2026-11-20: the default prompt plus the owner's CLAUDE.md reached the reviewer, which streamed invented tool calls.
  let sessionId;
  const {spawned,spawnChild}=fakeSpawn((m,emit)=>{if(m.type!=='user')return;
    emit({type:'system',subtype:'init',session_id:sessionId,model:'claude-opus-5-5',tools:[],mcp_servers:[]});
    emit({type:'result',subtype:'success',is_error:false,result:'{"verdict":"approved","feedback":""}',session_id:sessionId,
      modelUsage:{'claude-opus-5-5':{}},usage:{input_tokens:10,output_tokens:5}});});
  const reviewer=new ChildAgentSession({...base('claude'),executable:'C:/bin/claude.exe',model:'claude-opus-5-5',noTools:true},
    (file,args,o)=>{sessionId=args[args.indexOf('--session-id')+1];return spawnChild(file,args,o);},local);
  assert.equal((await reviewer.turn({prompt:'review',timeoutMs:10000})).state,'completed');
  const args=spawned[0].args;
  assert.equal(args[args.indexOf('--setting-sources')+1],'');assert.equal(args[args.indexOf('--tools')+1],'');
  assert.equal(args[args.indexOf('--system-prompt')+1],CLAUDE_REVIEWER_SYSTEM);assert.match(CLAUDE_REVIEWER_SYSTEM,/no tools/);
  // A drafting child keeps Claude Code's own prompt (it has file tools); only reviewers replace it.
  const drafter=fakeSpawn(()=>{});new ChildAgentSession({...base('claude'),executable:'C:/bin/claude.exe',model:'claude-opus-5-5'},drafter.spawnChild,local)
    .turn({prompt:'x',timeoutMs:200});
  await new Promise(r=>setTimeout(r,20));
  assert.ok(!drafter.spawned[0].args.includes('--system-prompt'));
  // Drafters do not read the owner's CLAUDE.md / AGENTS.md either (2026-11-21: ~17k tokens of owner rules per child).
  const d=drafter.spawned[0].args;assert.equal(d[d.indexOf('--setting-sources')+1],'');assert.notEqual(d[d.indexOf('--tools')+1],'');
});

test('a reviewer child whose CLI reports tools or emits a tool call fails closed',async()=>{
  for(const [init,toolUse,reason] of [[{tools:['Read'],mcp_servers:[]},false,'reviewer-tools-present'],[{mcp_servers:[]},false,'reviewer-tools-present'],
    [{tools:[],mcp_servers:[{name:'x'}]},false,'reviewer-tools-present'],[{tools:[],mcp_servers:[]},true,'reviewer-tool-use']]){
    let sessionId;
    const {spawnChild}=fakeSpawn((m,emit)=>{if(m.type!=='user')return;
      emit({type:'system',subtype:'init',session_id:sessionId,model:'claude-opus-5-5',...init});
      if(toolUse)emit({type:'assistant',message:{model:'claude-opus-5-5',content:[{type:'tool_use',name:'Read'}]}});
      emit({type:'result',subtype:'success',is_error:false,result:'ok',session_id:sessionId,modelUsage:{'claude-opus-5-5':{}},usage:{input_tokens:1,output_tokens:1}});});
    const s=new ChildAgentSession({...base('claude'),executable:'C:/bin/claude.exe',model:'claude-opus-5-5',noTools:true},
      (file,args,o)=>{sessionId=args[args.indexOf('--session-id')+1];return spawnChild(file,args,o);},local);
    const r=await s.turn({prompt:'review',timeoutMs:10000});
    assert.equal(r.state,'unconfirmed',reason);assert.equal(r.reason,reason);
  }
});

test('adaptive review deadline: the grant timeout until three reviews completed or for a larger prompt, else k x p95 with a floor, never above the ceiling',()=>{
  const s=(...walls)=>walls.map(wallMs=>({wallMs,promptBytes:10000}));
  assert.equal(adaptiveReviewDeadline([],1000,900000),900000);
  assert.equal(adaptiveReviewDeadline(s(60000,70000),1000,900000),900000);
  assert.equal(adaptiveReviewDeadline(s(60000,70000,100000),1000,900000),400000);
  assert.equal(adaptiveReviewDeadline(s(60000,70000,100000),20000,900000),900000,'a prompt larger than every sampled one gets the ceiling');
  assert.equal(adaptiveReviewDeadline(s(10000,10000,10000),1000,900000),180000,'floor');
  assert.equal(adaptiveReviewDeadline(s(300000,300000,300000),1000,900000),900000,'ceiling');
  assert.equal(adaptiveReviewDeadline(s(60000,70000,100000),1000,120000),120000,'a shorter grant timeout still wins');
  assert.equal(adaptiveReviewDeadline([{wallMs:NaN,promptBytes:1},{wallMs:-1,promptBytes:5},null,...s(60000)],1000,900000),900000,'junk samples do not count');
});

test('a malformed liveness history reads as empty instead of breaking the route',()=>{
  const h={'m':{},'review:m':'x','m2':[1,'a',-1,2],'review:m2':[[1000,10],[1,'a'],[NaN,1],[2000,20,3]]};
  assert.deepEqual(gapSeries(h,'m'),[]);assert.deepEqual(reviewSeries(h,'review:m'),[]);
  assert.deepEqual(gapSeries(h,'m2'),[1,2]);assert.deepEqual(reviewSeries(h,'review:m2'),[{wallMs:1000,promptBytes:10}]);
  assert.deepEqual(gapSeries(h,'absent'),[]);
});

test('adaptive stall window: cold default, k x p95 of observed gaps, floor and ceiling',()=>{
  assert.equal(adaptiveStallWindow([]),600000);
  const gaps=Array.from({length:100},(_,i)=>i<95?1000:60000);
  assert.equal(adaptiveStallWindow(gaps),Math.max(120000,4*1000));
  assert.equal(adaptiveStallWindow(Array(100).fill(100000)),400000);
  assert.equal(adaptiveStallWindow(Array(100).fill(500000)),900000);
});

test('Pi terminal authentication failures give a bounded reason without settling usage or retrying',async()=>{
  for(const [message,reason] of [
    ['Your authentication token has expired. Please try refreshing it.','authentication-required'],
    ['Invalid authentication token','authentication-required'],
    ['Subscription quota exhausted','quota-exhausted'],
    ['Unknown provider failure','child-error'],
  ]){
    const fake=fakeSpawn((msg,emit)=>{
      if(msg.type==='set_auto_retry')emit({id:msg.id,type:'response',success:true});
      if(msg.type==='prompt')emit({type:'message_end',message:{role:'assistant',provider:'openai-codex',model:'gpt-6.1-sol',
        stopReason:'error',errorMessage:message,usage:{input:0,output:0,totalTokens:0},content:[]}});
    });
    const session=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol'},fake.spawnChild,local);
    try{
      const result=await session.turn({prompt:'draft',timeoutMs:10000});
      assert.equal(result.state,'unconfirmed');assert.equal(result.reason,reason);
      assert.equal(result.usage,undefined,'error usage placeholders must not clear the unknown attempt');
      assert.equal(result.localExecution.state,'stopped');
      const next=await session.turn({prompt:'retry',timeoutMs:10000});
      assert.equal(next.state,'not-started');assert.equal(fake.spawned.length,1);
      assert.equal(fake.spawned[0].lines.filter(line=>line.type==='prompt').length,1);
    }finally{await session.close();}
  }
});

test('successful child content mentioning authentication is ordinary task output',async()=>{
  const text='Your authentication token has expired. Please try refreshing it.';
  const fake=fakeSpawn(piTurn(text));
  const session=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol'},fake.spawnChild,local);
  try{const result=await session.turn({prompt:'quote this error',timeoutMs:10000});
    assert.equal(result.state,'completed');assert.equal(result.response,text);
  }finally{await session.close();}
});

test('missing Pi identity and malformed usage are unconfirmed rather than successful zero usage',async()=>{
  for(const missingIdentity of [true,false]){
    const fake=fakeSpawn((msg,emit)=>{if(msg.type!=='prompt')return;
      emit({type:'message_end',message:{role:'assistant',...(missingIdentity?{}:{provider:'openai-codex',model:'gpt-6.1-sol'}),
        stopReason:'stop',usage:{},content:[{type:'text',text:'done'}]}});emit({type:'agent_end'});});
    const s=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol'},fake.spawnChild,local);
    try{const result=await s.turn({prompt:'go',timeoutMs:10000});assert.equal(result.state,'unconfirmed');
      assert.equal(result.reason,missingIdentity?'model-unverified':'invalid-usage');}finally{await s.close();}
  }
});

test('native missing usage is not silently counted as zero',async()=>{
  let id;const fake=fakeSpawn((msg,emit)=>{if(msg.type!=='user')return;
    emit({type:'system',subtype:'init',session_id:id,model:'claude-opus-5-5'});
    emit({type:'result',subtype:'success',is_error:false,result:'done',session_id:id,usage:{}});});
  const s=new ChildAgentSession({...base('claude'),model:'claude-opus-5-5'},(f,a,o)=>{
    id=a[a.indexOf('--session-id')+1];return fake.spawnChild(f,a,o);},local);
  try{const result=await s.turn({prompt:'go',timeoutMs:10000});assert.equal(result.state,'unconfirmed');assert.equal(result.reason,'invalid-usage');}
  finally{await s.close();}
});

test('reopened child refuses a missing or corrupt usage ledger before starting any process',async()=>{
  for(const damaged of ['missing','malformed','negative']){
    const options={...base('pi'),model:'openai-codex/gpt-6.1-sol'},first=fakeSpawn(piTurn('one'));
    const s=new ChildAgentSession(options,first.spawnChild,local),result=await s.turn({prompt:'go',timeoutMs:10000});await s.close();
    const file=join(options.stateDir,result.conversationId+'.usage.json');
    if(damaged==='missing')unlinkSync(file);else writeFileSync(file,damaged==='malformed'?'{broken':JSON.stringify({turns:-1,usage:{}}));
    const bytes=damaged==='missing'?null:readFileSync(file,'utf8'),second=fakeSpawn(piTurn('two'));
    const reopened=new ChildAgentSession({...options,conversationId:result.conversationId},second.spawnChild,local);
    const stopped=await reopened.turn({prompt:'continue',timeoutMs:10000});
    assert.equal(stopped.state,'not-started');assert.equal(stopped.reason,'child-usage-ledger-unavailable');assert.equal(second.spawned.length,0);
    if(bytes!==null)assert.equal(readFileSync(file,'utf8'),bytes);
    await reopened.close();
  }
});

test('a paid child is stopped once its reported spend reaches the turn allowance; a turn under it reports a billed cost',async()=>{
  const billed=cost=>({input:100,output:20,cacheRead:0,cacheWrite:0,totalTokens:120,cost:{total:cost,totalFromProvider:true}});
  const over=fakeSpawn(piTurn('done',billed(0.3)));
  const s=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol'},over.spawnChild,local);
  const r=await s.turn({prompt:'go',timeoutMs:10000,maxCostUsd:0.2});
  assert.equal(r.state,'unconfirmed');assert.equal(r.reason,'cost-limit');
  assert.equal(r.actualCostUsd,0.3,'a stopped turn still says what it already spent, so the ledger can charge at least that');
  const under=fakeSpawn(piTurn('done',billed(0.05)));
  const s2=new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol'},under.spawnChild,local);
  const r2=await s2.turn({prompt:'go',timeoutMs:10000,maxCostUsd:0.2});
  assert.equal(r2.state,'completed');assert.equal(r2.actualCostUsd,0.05);assert.equal(r2.costReported,true);
  // A catalogue estimate (no provider total) is never reported as the charge.
  const est=fakeSpawn(piTurn('done'));
  const r3=await new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol'},est.spawnChild,local).turn({prompt:'go',timeoutMs:10000});
  assert.equal(r3.state,'completed');assert.equal(r3.costReported,undefined);
  // A provider total that is not a usable number is not a billed figure either.
  const bad=fakeSpawn(piTurn('done',billed(Number.NaN)));
  const r4=await new ChildAgentSession({...base('pi'),model:'openai-codex/gpt-6.1-sol'},bad.spawnChild,local).turn({prompt:'go',timeoutMs:10000});
  assert.equal(r4.costReported,undefined);
});

test('a paid child keeps Pi compaction: a summary after agent_end is billed to the same turn, which ends only when Pi settles',async()=>{
  const billed=cost=>({input:100,output:20,cacheRead:0,cacheWrite:0,totalTokens:120,cost:{total:cost,totalFromProvider:true}});
  const paidModel={provider:'openrouter',model:'deepseek/deepseek-v4-flash'};
  const script=(msg,emit)=>{
    if(msg.type==='set_auto_retry'){emit({id:msg.id,type:'response',command:'set_auto_retry',success:true});return;}
    if(msg.type!=='prompt')return;
    emit({id:msg.id,type:'response',command:'prompt',success:true});
    emit({type:'message_end',message:{role:'assistant',...paidModel,stopReason:'stop',usage:billed(0.01),content:[{type:'text',text:'done'}]}});
    emit({type:'agent_end',messages:[]});
    emit({type:'compaction_start',reason:'threshold'});
    emit({type:'compaction_end',reason:'threshold',result:{summary:'s',firstKeptEntryId:'e',tokensBefore:900000,estimatedTokensAfter:30000,usage:billed(0.02)},aborted:false,willRetry:false});
    emit({type:'agent_settled',aborted:false});
  };
  const f=fakeSpawn(script);
  const s=new ChildAgentSession({...base('pi'),model:'openrouter/deepseek/deepseek-v4-flash'},f.spawnChild,local);
  const r=await s.turn({prompt:'go',timeoutMs:10000,maxCostUsd:1});
  assert.equal(r.state,'completed');assert.equal(r.costReported,true);
  assert.equal(Math.round(r.actualCostUsd*1000),30,'the reply and the summary are both charged to the turn');
  assert.ok(!f.spawned[0].lines.some(l=>l.type==='set_auto_compaction'),'compaction is not switched off');
  // A summary that ends without its usage may still have been billed: the turn is no longer reported.
  const g=fakeSpawn((msg,emit)=>{script(msg,e=>emit(e.type==='compaction_end'?{type:'compaction_end',reason:'threshold',aborted:true,willRetry:false}:e));});
  const r2=await new ChildAgentSession({...base('pi'),model:'openrouter/deepseek/deepseek-v4-flash'},g.spawnChild,local).turn({prompt:'go',timeoutMs:10000,maxCostUsd:1});
  assert.equal(r2.state,'completed');assert.equal(r2.costReported,undefined);
  // Pi turns down a compaction before any model call when there is nothing old enough to summarise: nothing billed.
  const h=fakeSpawn((msg,emit)=>{script(msg,e=>emit(e.type==='compaction_end'?{type:'compaction_end',reason:'manual',aborted:false,willRetry:false,
    errorMessage:'Compaction failed: Nothing to compact (session too small)'}:e));});
  const r3=await new ChildAgentSession({...base('pi'),model:'openrouter/deepseek/deepseek-v4-flash'},h.spawnChild,local).turn({prompt:'go',timeoutMs:10000,maxCostUsd:1});
  assert.equal(r3.costReported,true);
});

test('a paid child whose context passed the priced limit is compacted before the next prompt, once until it grows again',async()=>{
  let context=300000;const sent=[];
  const f=fakeSpawn((msg,emit)=>{sent.push(msg.type);
    if(msg.type==='set_auto_retry'){emit({id:msg.id,type:'response',command:'set_auto_retry',success:true});return;}
    if(msg.type==='compact'){emit({type:'compaction_start',reason:'manual'});
      emit({type:'compaction_end',reason:'manual',result:{summary:'s',firstKeptEntryId:'e',tokensBefore:context,estimatedTokensAfter:40000,
        usage:{input:context,output:500,cacheRead:0,cacheWrite:0,totalTokens:context+500,cost:{total:0.05,totalFromProvider:true}}},aborted:false,willRetry:false});
      context=40000;emit({id:msg.id,type:'response',command:'compact',success:true});return;}
    if(msg.type!=='prompt')return;
    emit({id:msg.id,type:'response',command:'prompt',success:true});
    emit({type:'message_end',message:{role:'assistant',provider:'openrouter',model:'deepseek/deepseek-v4-pro',stopReason:'stop',
      usage:{input:context,output:100,cacheRead:0,cacheWrite:0,totalTokens:context+100,cost:{total:0.01,totalFromProvider:true}},content:[{type:'text',text:'ok'}]}});
    emit({type:'agent_end',messages:[]});emit({type:'agent_settled',aborted:false});});
  const s=new ChildAgentSession({...base('pi'),model:'openrouter/deepseek/deepseek-v4-pro'},f.spawnChild,local);
  await s.turn({prompt:'one',timeoutMs:10000,maxCostUsd:1,compactAboveTokens:250000});
  assert.deepEqual(sent.filter(t=>t!=='set_auto_retry'),['prompt'],'the first round has nothing to compact');
  const r=await s.turn({prompt:'two',timeoutMs:10000,maxCostUsd:1,compactAboveTokens:250000});
  assert.deepEqual(sent.filter(t=>t!=='set_auto_retry'),['prompt','compact','prompt'],'compacted before the prompt was sent');
  assert.equal(Math.round(r.actualCostUsd*1000),60,'the summary is billed to the round that needed it');
  await s.turn({prompt:'three',timeoutMs:10000,maxCostUsd:1,compactAboveTokens:250000});
  assert.equal(sent.filter(t=>t==='compact').length,1,'a small context is not compacted again');
});
