import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve,sep } from 'node:path';
import { fauxAssistantMessage,fauxToolCall } from '@earendil-works/pi-ai';
import { AgyWorker } from '../src/runtime/delegation/agy-worker.ts';
import { agentTools } from '../src/runtime/delegation/agent-tools.ts';
import { openFixture,context } from './fixtures/durable-runtime.mjs';

const toolCall=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const lastResult=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);

for(const approved of [true,false])test('Durable main starts and collects a host-scoped agent: '+approved,async()=>{
 const directory=mkdtempSync(join(tmpdir(),'mira-agy-tool-'));
 let worker,calls=0,observedSignal,collected;
 const runtime=await openFixture(directory,{
  extensionsFactory:authority=>{
   worker=new AgyWorker(join(directory,'agy.sqlite'),authority,{
    id:'test',expiresAt:Date.now()+60000,maxCalls:2,executable:process.execPath,cwd:directory,
    models:{'gemini-3.8-flash-medium':'gemini'},timeoutMs:3000,
   },()=>approved,async input=>{
    calls++;observedSignal=input.signal;assert.equal(input.prompt,'Only this bounded source packet.');
    return {state:'completed',conversationId:'01234567-89ab-cdef-0123-456789abcdef',
     response:'Candidate with evidence.',numTurns:1,usage:{input_tokens:3,output_tokens:2,total_tokens:5},
     stdout:'host-only trace',stderr:'',wallMs:10,exitCode:0};
   });
   return [agentTools({runtimeId:'fixture',authority,routes:[{agent:'gemini',worker,idPrefix:'agy-'}]})];
  },
  responses:[toolCall('start_agent',{agent:'gemini',model:'gemini-3.8-flash-medium',brief:'Only this bounded source packet.'}),
   c=>{const text=JSON.stringify(c.messages.at(-1));if(!approved){collected=text;return fauxAssistantMessage('Need an allowed route.');}
    const r=lastResult(c);assert.equal(r.agent,'gemini');assert.match(r.requestId,/^agy-/);return toolCall('collect_agent',{requestId:r.requestId,waitMs:1000});},
   c=>{collected=lastResult(c);return fauxAssistantMessage('Host validation is required.');}],
 });
 try{
  const result=await(await runtime.root.submit({type:'input',content:'Prepare a source draft.',requestId:'one'},context)).wait(context);
  assert.equal(result.status,'done');assert.equal(calls,approved?1:0);
  if(approved){assert.ok(observedSignal instanceof AbortSignal);assert.equal(collected.state,'completed');assert.equal(collected.response,'Candidate with evidence.');}
  else assert.match(collected,/not-approved/);
 }finally{
  await runtime.close();worker.close();
  assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-agy-tool-'));
  rmSync(directory,{recursive:true,force:true});
 }
});

const authority={current:()=>({workId:'w',revision:1})};
const api={conversationId:'c',taskId:'t'};
const stub=(maximum)=>({toolTimeoutMaximum:maximum,attempts:()=>[]});
const tools=(routes,options={})=>Object.fromEntries(agentTools({runtimeId:'fixture',authority,routes,...options}).tools.map(t=>[t.name,t]));

test('one agent tool set replaces the per-vendor tools; only configured agents are offered',()=>{
 const gemini=tools([{agent:'gemini',worker:stub(180000),idPrefix:'agy-'}]);
 assert.deepEqual(Object.keys(gemini).sort(),['cancel_agent','collect_agent','message_agent','read_agent_file','start_agent']);
 const start=gemini.start_agent.parameters;
 assert.deepEqual(start.properties.agent.anyOf.map(x=>x.const),['gemini']);
 assert.ok(start.required.includes('brief'));assert.ok(!('withhold' in start.properties));assert.ok(!('documentPages' in start.properties));
 assert.ok(!('targetDir' in start.properties));
 assert.ok(!('model' in gemini.message_agent.parameters.properties));
 const all=tools([{agent:'gemini',worker:stub(180000),idPrefix:'agy-'},{agent:'claude',worker:stub(1800000),idPrefix:'claudeagent-',forward:()=>'owner words'},
  {agent:'openai',worker:stub(1800000),idPrefix:'piagent-',forward:()=>'owner words',preparePages:()=>''}],{resolveTargetDir:(_id,dir)=>dir});
 const both=all.start_agent.parameters;
 assert.deepEqual(both.properties.agent.anyOf.map(x=>x.const),['gemini','claude','openai']);
 assert.ok(!both.required.includes('brief'));assert.ok(both.required.includes('withhold'));assert.ok('documentPages' in both.properties);
 assert.equal(both.properties.timeoutMs.maximum,1800000);
 assert.equal(both.properties.targetDir.maxLength,1000);
 assert.ok(!both.required.includes('targetDir')&&!('targetDir' in all.message_agent.parameters.properties));
 assert.ok(all.start_agent.description.length<650);
 assert.ok(all.message_agent.parameters.required.includes('withhold'));
 for(const tool of Object.values(all)){
  assert.ok(tool.description.length<700,tool.name+' '+tool.description.length);
  assert.doesNotMatch(tool.description,/\bhash(es)?\b|receipt|evidence|unsent/i,tool.name);
 }
 assert.throws(()=>tools([]),/invalid-agent-routes/);
 assert.throws(()=>tools([{agent:'gemini',worker:stub(1),idPrefix:'agy-'},{agent:'gemini',worker:stub(1),idPrefix:'agy2-'}]),/invalid-agent-routes/);
});

test('the shared schema keeps each route\'s own limits',async()=>{
 const all=tools([{agent:'gemini',worker:stub(180000),idPrefix:'agy-'},{agent:'claude',worker:stub(1800000),idPrefix:'claudeagent-',forward:()=>'owner words'}]);
 const start=args=>all.start_agent.execute(args,api,{});
 await assert.rejects(start({agent:'gemini',model:'m',withhold:[]}),/agent-needs-brief:gemini/);
 await assert.rejects(start({agent:'gemini',model:'m',brief:'b',withhold:[],constraints:[{segment:'t1.1',quote:'q'}]}),/agent-gets-brief-only:gemini/);
 await assert.rejects(start({agent:'gemini',model:'m',brief:'b',withhold:[],timeoutMs:600000,timeoutReason:'long'}),/agent-timeout-above-maximum:180000/);
 await assert.rejects(start({agent:'claude',model:'m',withhold:[],documentPages:[{documentId:'document-'+'a'.repeat(64),pageNo:1}]}),/agent-document-pages-unavailable:claude/);
 await assert.rejects(start({agent:'openai',model:'m',brief:'b',withhold:[]}),/agent-not-configured:openai/);
 for(const name of ['collect_agent','read_agent_file','cancel_agent','message_agent'])
  await assert.rejects(all[name].execute({requestId:'pireview-'+'0'.repeat(64),path:'a',brief:'b',withhold:[]},api,{}),/unknown-agent-request/,name);
});
