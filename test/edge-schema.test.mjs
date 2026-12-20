import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cachedFields,gradeSchema,recordSchema,saveCandidate,schemaKey} from '../src/runtime/delegation/edge-schema.ts';
import {gradeFlow,recordFlow} from '../src/runtime/delegation/edge-flow.ts';

test('a schema is reusable only after independent approval and a complete owner grade',()=>{
  const data=new Map();
  const journal={get:key=>data.get(key),put:(key,value)=>data.set(key,JSON.parse(JSON.stringify(value)))};
  const o={directory:'one',key:'project',profile:'profile',journal,privacy:false};
  const question='give one observation';
  const paths=['inbox/a.txt'];
  const key=schemaKey(o,question,paths,1);
  for(const other of [
    schemaKey({...o,directory:'two'},question,paths,1),
    schemaKey({...o,key:'different-project'},question,paths,1),
    schemaKey({...o,profile:'another-profile'},question,paths,1),
    schemaKey(o,question,['inbox/b.txt'],1),
    schemaKey(o,'different request',paths,1),
  ]) assert.notEqual(key,other);
  const schema=[{name:'total',type:'integer'}];
  const approval={approved:true};
  const center={author:'openai',planner:'openai',reviewer:'google'};
  const f={id:'approved-flow',profile:o.profile,adoption:approval,center};
  saveCandidate(o,f,key,[{...schema[0],answer:5}]);

  const grade={id:f.id,requirements:100,coverage:100,interventions:0};
  recordSchema(journal,o.key,{...f,center:{...center,reviewer:'openai'}},'answered');
  gradeSchema(o,grade,100);
  assert.equal(cachedFields(o,key),undefined);
  recordSchema(journal,o.key,f,'answered');
  gradeSchema(o,{id:f.id},100);
  gradeSchema(o,{...grade,interventions:1},100);
  gradeSchema({...o,privacy:true},grade,100);
  assert.equal(cachedFields(o,key),undefined);
  gradeSchema(o,grade,100);
  assert.deepEqual(cachedFields(o,key),schema);
  assert.equal(cachedFields({...o,privacy:true},key),undefined);

  gradeSchema(o,grade,95);
  assert.equal(cachedFields(o,key),undefined);
  gradeSchema(o,grade,100);
  recordSchema(journal,o.key,{...f,boundary:{schemaHit:true,issues:[{cause:'planning'}]}},'blocked');
  assert.equal(cachedFields(o,key),undefined);
});

test('review receipts and corrected positions are attributed to the answering round',t=>{
  const directory=mkdtempSync(join(tmpdir(),'mira-review-value-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const journal={put(){}};
  const boundary={units:3,takeovers:0,filled:[2],issues:[
    {stage:'review-0',cause:'content',actor:'local',positions:[2]},
    {stage:'review-0',cause:'content',actor:'local',positions:[2,3]},
  ]};
  const nodes=[
    {id:'review-0',kind:'review-0',receiptId:'first',model:'gemini',ms:40,state:'answered'},
    {id:'review-0-lookup',kind:'review-0-lookup',model:'rust',ms:2,state:'completed'},
    {id:'review-0-resume',kind:'review-0-resume',receiptId:'resumed',model:'gemini',ms:30,state:'answered'},
  ];
  const receipt=(id,total,cache)=>({id,route:'agy-review',model:'gemini',state:'completed',
    metrics:[{role:'total',delta:total},{role:'cacheRead',delta:cache}]});
  const usage={requests:[receipt('first',200,40),receipt('resumed',80,0)]};
  const flow={id:'work',caseId:'case',profile:'profile',plan:{route:'center',class:'general'},
    policy:'center',start:0,timings:{},nodes,remote:[],tools:new Set(),before:new Set(),boundary,
    adoption:{approved:true,origins:['local','local','local'],replaced:[2,3]},
    center:{worker:'local',author:'openai',planner:'openai',reviewer:'google'}};
  recordFlow(directory,journal,'scope',flow,usage,'answered');
  const sample=JSON.parse(readFileSync(join(directory,'edge-workflows.jsonl'),'utf8'));
  assert.deepEqual(sample.boundary.reviewRounds.map(r=>[r.stage,r.fresh,r.positions]),[
    ['review-0',160,[]],['review-0-resume',80,[2,3]],
  ]);
  assert.equal(sample.boundary.verifyFresh,240);
  assert.equal(sample.boundary.verifyMs,70);
  assert.deepEqual(sample.boundary.reviewChanges,[2,3]);
  assert.deepEqual(sample.boundary.rustOverruled,[2]);
  gradeFlow(directory,{...sample,requirements:100,coverage:100,interventions:0},100);
  const grades=readFileSync(join(directory,'edge-center-grades.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(grades.at(-1).boundary.reviewOutcome,'match');
});
