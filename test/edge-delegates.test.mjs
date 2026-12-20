import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {Value} from 'typebox/value';
import {agentTools} from '../src/runtime/delegation/agent-tools.ts';

const engine=new URL('../target/release/'+(process.platform==='win32'?'mira-edge.exe':'mira-edge'),import.meta.url);
const enabled={skip:!existsSync(engine)};
const api={taskId:101,conversationId:'chat'};

function fixture({refuse,unknown,offline,unavailable,write}={}){
  const logs=[],stored=new Map(),records=[],attempts=new Map();
  const routes=['openai','claude','gemini'].map(agent=>({
    agent,idPrefix:agent+'-',
    beforeSend:async(model,id)=>{
      logs.push(['admit',agent,model,id]);
      if(refuse===agent)throw Error('reserve reached');
    },
    worker:{
      isolatedCandidate:agent!=='gemini',
      attempts:()=>[...attempts.values()].filter(a=>a.agent===agent),
      ticket:(requestId,binding)=>({requestId,binding,state:'running'}),
      timing:()=>null,progress:()=>null,queued:()=>undefined,flushMessages:()=>{},
      launch:attempt=>{
        const item={...attempt,agent};
        attempts.set(attempt.id,item);
        logs.push(['launch',agent,attempt.prompt,attempt.files]);
        return {requestId:attempt.id,binding:attempt.binding,state:'running'};
      },
      collect:async(requestId,binding)=>{
        logs.push(['collect',agent]);
        await new Promise(resolve=>setImmediate(resolve));
        return {requestId,binding,state:unknown===agent?'unconfirmed':'completed',result:{response:agent+' evidence'}};
      },
    },
  }));
  const ext=agentTools({
    runtimeId:'fixture',authority:{current:workId=>({workId}),assertCurrent:()=>{}},routes,
    taskTypes:['bulk-extract'],readSkill:name=>'shared '+name,existingFile:()=>true,
    edgeCandidates:(_taskType,role)=>offline?[]:[{agent:'openai',model:'g',headroom:80,score:1,
      ...(role?{preservesSuccess:false,tokens:50,wallMs:100}:{} )},
      {agent:'claude',model:'c',headroom:60,...(role?{preservesSuccess:true,tokens:500,wallMs:200}:{} )},
      {agent:'gemini',model:'a',headroom:10}]
      .filter(c=>!unavailable?.has(c.agent)),
    edgeWorkflowJournal:{get:key=>stored.get(key),fixed:(key,value)=>{
      if(stored.has(key))assert.deepEqual(stored.get(key),value);else stored.set(key,value);
    }},
    edgeRecord:r=>records.push(r),
    ...(write?{apply:async()=>{throw Error('start must not publish');}}:{}),
  });
  const tool=ext.tools.find(t=>t.name==='run_agent_workflow');
  const run=async(nodes)=>{
    assert.ok(Value.Check(tool.parameters,{nodes}));
    return JSON.parse((await tool.execute({nodes},api,{})).output[0].text);
  };
  const startTool=ext.tools.find(t=>t.name==='start_agent');
  const start=async(args,taskId=101)=>{
    assert.ok(Value.Check(startTool.parameters,args),JSON.stringify(startTool.parameters));
    return JSON.parse((await startTool.execute(args,{...api,taskId},{})).output[0].text);
  };
  return {run,start,logs,records};
}
const task=(id,opts={})=>({id,brief:'Read source and report one fact',files:['inbox/a.md'],...opts});

test('the Rust frontier runs independent providers before forwarding the dependent evidence',enabled,async()=>{
  const {run,logs,records}=fixture();
  const graph=[task('find',{skills:['shared-research']}),task('verify',{agent:'openai',taskType:'bulk-extract'}),
    task('merge',{agent:'gemini',deps:['find','verify']})];
  const result=await run(graph);
  assert.equal(result.state,'completed');
  assert.deepEqual(logs.map(([action,agent])=>action+' '+agent),[
    'admit openai','admit claude','launch openai','launch claude','collect openai',
    'collect claude','admit gemini','launch gemini','collect gemini',
  ]);
  const [, , prompt,files]=logs.find(([action,agent])=>action==='launch'&&agent==='gemini');
  assert.match(prompt,/openai evidence/);assert.match(prompt,/claude evidence/);
  assert.deepEqual(files,['inbox/a.md']);
  assert.deepEqual(records.map(r=>r.id).sort(),['0','1','2']);
  assert.deepEqual(records.at(-1).deps,['0','1']);
  const before=logs.length;
  assert.deepEqual(await run(graph),result);
  assert.equal(logs.length,before,'confirmed results must be reused without dispatch');
});

test('unknown delivery halts dependent work and never resends the original request',enabled,async()=>{
  const unavailable=new Set(['gemini']);
  const {run,logs,records}=fixture({unknown:'claude',unavailable});
  const graph=[task('find',{agent:'claude'}),task('merge',{agent:'openai',deps:['find']}),task('separate',{agent:'gemini'})];
  for(let i=0;i<2;i++){
    const result=await run(graph);
    assert.equal(result.state,'stopped');
    assert.equal(result.results[0].state,'unconfirmed');
    assert.match(result.next,/Do not repeat/);
    assert.deepEqual(result.unassigned,['merge','separate']);
    unavailable.clear();
  }
  assert.deepEqual(logs.filter(([action])=>action==='launch').map(([,agent])=>agent),['claude']);
  assert.equal(records.length,1);
});

test('cycle or refused pinned route never dispatches another provider',enabled,async()=>{
  const cycle=fixture();
  assert.equal((await cycle.run([task('a',{deps:['b']}),task('b',{deps:['a']})])).state,'invalid');
  assert.deepEqual(cycle.logs,[]);
  const refused=fixture({refuse:'claude'});
  const result=await refused.run([task('a',{agent:'claude'})]);
  assert.equal(result.state,'stopped');
  assert.equal(result.results[0].state,'not-started');
  assert.equal(refused.logs.length,1);
  const offline=fixture({offline:true});
  assert.deepEqual(await offline.run([task('a',{agent:'claude'})]),{state:'stopped',results:[],unassigned:['a']});
  assert.deepEqual(offline.logs,[]);
});

test('Git roles preserve measured successes, honor model pins, and never reroute a replay',enabled,async()=>{
  const ineligible=new Set();
  const {start,logs,records}=fixture({write:true,unavailable:ineligible});
  const author={agent:'auto',role:'author',taskType:'other',brief:'Change only the API fixture',files:['src/fixture.ts']};
  const first=await start(author);
  assert.equal(first.agent,'claude');
  assert.equal(records[0].kind,'author');
  ineligible.add('claude');
  assert.deepEqual(await start(author),first);
  const repair={...author,role:'repair',model:'g'};
  assert.equal((await start(repair,102)).agent,'openai');
  assert.equal((await start({...repair,model:'a'},103)).state,'not-started');
  const launches=logs.filter(([action])=>action==='launch');
  assert.deepEqual(launches.map(([,agent])=>agent),['claude','openai']);
  assert.match(launches[0][2],/delegated author.*candidate copies.*\nChange only the API fixture/);
  assert.match(launches[1][2],/delegated repair.*candidate copies/);
});
