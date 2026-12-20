import test from 'node:test';
import assert from 'node:assert/strict';
import {Value} from 'typebox/value';
import {agentTools} from '../src/runtime/delegation/agent-tools.ts';

test('all worker routes receive only requested host-selected skill entries',async()=>{
  const launches=[],reads=[];
  const worker={attempts:()=>[],timing:()=>null,progress:()=>null,launch:attempt=>{
    launches.push(attempt);
    return {requestId:attempt.id,state:'running',binding:attempt.binding};
  }};
  const routes=['gemini','claude','openai'].map(agent=>({agent,idPrefix:agent+'-',worker,
    ...(agent==='gemini'?{}:{forward:()=>({prompt:'Original user task',ownerText:'Original user task'})})}));
  const options={runtimeId:'fixture',authority:{current:workId=>({workId,revision:1})},subPolicy:'Host policy',routes};
  const readSkill=name=>{
    reads.push(name);
    if(name!=='shared-writing')throw Error('agent-skill-not-configured:'+name);
    return 'Write a faithful brief.';
  };
  const start=agentTools({...options,readSkill}).tools.find(tool=>tool.name==='start_agent');
  const api={taskId:'task',conversationId:'chat'};
  const args={agent:'gemini',brief:'Prepare a brief.',files:[],model:'test',withhold:[]};
  const explicit={...args,skills:['shared-writing']};
  const disabled=agentTools(options).tools.find(tool=>tool.name==='start_agent');
  assert.equal(Value.Check(disabled.parameters,explicit),false);
  assert.equal(Value.Check(start.parameters,{...explicit,skills:['../private/SKILL.md']}),false);
  await assert.rejects(start.execute({...explicit,skills:['unlisted']},api,{}),/agent-skill-not-configured/);
  assert.equal(launches.length,0);
  await start.execute(args,api,{});
  for(const {agent} of routes)await start.execute({...explicit,agent},api,{});
  assert.deepEqual(reads,['unlisted','shared-writing','shared-writing','shared-writing']);
  assert.doesNotMatch(launches[0].prompt,/shared-writing/);
  for(const launch of launches.slice(1)){
    assert.match(launch.prompt,/^Host policy/);
    assert.match(launch.prompt,/\{"name":"shared-writing","content":"Write a faithful brief\."\}/);
    assert.deepEqual(launch.files,[]);
  }
  assert.match(launches.at(-1).prompt,/Original user task/);
});
