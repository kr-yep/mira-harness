import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {observeProgress,validateProgressState} from '../src/runtime/main/progress-observations.ts';

const hash=value=>createHash('sha256').update(value).digest('hex');
const event=(changes={})=>({tool:'read_files',argumentsHash:hash('args'),sourceHash:hash('source'),
 resultHash:hash('result'),resultState:'success',progressHash:hash('progress'),...changes});
const initial=()=>({seen:{},progressHash:null});
const fingerprint=e=>hash(`tool:${e.tool}|args:${e.argumentsHash}|src:${e.sourceHash}|res:${e.resultHash}|state:${e.resultState}`);
const run=(state,e=event(),threshold=3)=>observeProgress(state,e,threshold);

test('identical observations warn exactly at threshold and retain safe counts afterwards',()=>{
 for(const threshold of [2,3,1000]){
  let state=initial(),warnings=[];
  for(let count=1;count<=threshold+2;count++){
   const observed=run(state,event(),threshold);state=observed.state;
   assert.equal(state.seen[fingerprint(event())],count);
   if(observed.warning)warnings.push(observed.warning);
  }
  assert.deepEqual(warnings,[{kind:'unchanged-observation',repeats:threshold,fingerprint:fingerprint(event())}]);
 }
});

test('same tool with different arguments, sources, results and result states represents distinct observations',()=>{
 const events=[event(),event({argumentsHash:hash('other-args')}),event({sourceHash:hash('other-source')}),
  event({resultHash:hash('other-result')}),event({resultState:'error'}),event({tool:'read_resource'})];
 let state=initial();
 for(let round=1;round<=3;round++)for(const e of events){
  const observed=run(state,e);state=observed.state;
  assert.equal(state.seen[fingerprint(e)],round);
  assert.equal(observed.warning?.kind??null,round===3?(e.resultState==='error'?'repeated-error':'unchanged-observation'):null);
 }
 assert.equal(Object.keys(state.seen).length,events.length);
 assert.notEqual(fingerprint(events[0]),fingerprint(events[4]),'success and error must not share a fingerprint');
});

test('interleaved recurrence is counted independently and changed source is not inferred progress',()=>{
 const a=event(),b=event({sourceHash:hash('changed-source')});let state=initial();
 for(const [e,count,warn]of [[a,1,false],[b,1,false],[a,2,false],[b,2,false],[a,3,true],[b,3,true],[a,4,false]]){
  const observed=run(state,e);state=observed.state;assert.equal(state.seen[fingerprint(e)],count);
  assert.equal(Boolean(observed.warning),warn);assert.equal(state.progressHash,a.progressHash);
 }
 assert.equal(Object.keys(state.seen).length,2);
});

test('confirmed progress resets all old observations and establishes a new recurrence epoch',()=>{
 let state=initial();for(const e of [event(),event(),event({resultState:'error'})])state=run(state,e).state;
 const progressed=event({progressHash:hash('real-progress')});
 let observed=run(state,progressed);assert.equal(observed.warning,null);assert.deepEqual(observed.state.seen,{[fingerprint(progressed)]:1});
 assert.equal(observed.state.progressHash,progressed.progressHash);
 observed=run(observed.state,progressed);assert.equal(observed.warning,null);
 observed=run(observed.state,progressed);assert.equal(observed.warning.repeats,3);
 const changedAgain=run(observed.state,event({progressHash:hash('another-progress'),resultState:'error'}));
 assert.equal(changedAgain.warning,null);assert.equal(Object.values(changedAgain.state.seen)[0],1);
});

test('unknown observations preserve counts and prior progress even with a changed progress hash',()=>{
 let state=initial();const emptyUnknown=run(state,event({resultState:'unknown'}));
 assert.deepEqual(emptyUnknown.state,state);assert.equal(emptyUnknown.warning,null);
 for(let count=0;count<2;count++)state=run(state).state;
 const before=structuredClone(state);
 for(const changes of [{},{progressHash:hash('unconfirmed-progress')},{sourceHash:hash('new-source'),resultHash:hash('unconfirmed-result')}]){
  const observed=run(state,event({...changes,resultState:'unknown'}));assert.deepEqual(observed.state,before);
  assert.equal(observed.warning,null);assert.notEqual(observed.state,state);assert.notEqual(observed.state.seen,state.seen);state=observed.state;
 }
 const confirmed=run(state);assert.equal(confirmed.warning.repeats,3);
 const full={seen:{[fingerprint(event())]:Number.MAX_SAFE_INTEGER},progressHash:event().progressHash};
 assert.deepEqual(run(full,event({resultState:'unknown'})).state,full,'unknown must never increment even at overflow boundary');
});

test('inputs and previous results remain immutable, including frozen dictionaries',()=>{
 const e=Object.freeze(event()),state=Object.freeze({seen:Object.freeze({}),progressHash:null});
 const first=run(state,e);assert.deepEqual(state,{seen:{},progressHash:null});assert.deepEqual(e,event());
 const snapshot=structuredClone(first);Object.freeze(first.state.seen);Object.freeze(first.state);
 const next=run(first.state,e);assert.deepEqual(first,snapshot);assert.notEqual(next.state,first.state);assert.notEqual(next.state.seen,first.state.seen);
 next.state.seen[fingerprint(e)]=99;assert.equal(first.state.seen[fingerprint(e)],1);
});

test('inherited fingerprint values never become an observation count',()=>{
 const e=event(),key=fingerprint(e);
 Object.defineProperty(Object.prototype,key,{value:99,configurable:true,writable:true});
 try{
  const state={seen:{},progressHash:e.progressHash},result=run(state,e);
  assert.equal(result.state.seen[key],1);assert.equal(Object.hasOwn(result.state.seen,key),true);
  assert.equal(Object.hasOwn(state.seen,key),false);assert.equal(Object.getPrototypeOf(result.state.seen),Object.prototype);
 }finally{delete Object.prototype[key];}
});

test('malformed event objects, prototype payloads and hash fields fail closed',()=>{
 for(const invalid of [null,undefined,[],42,'event',Object.create(null),Object.create(event()),new Date(),
  {...event(),extra:true},Object.fromEntries(Object.entries(event()).filter(([key])=>key!=='tool')),
  {...event(),tool:''},{...event(),tool:'tool name'},{...event(),tool:'x'.repeat(101)},
  {...event(),resultState:'pending'},JSON.parse('{"__proto__":{"polluted":true}}')])
  assert.throws(()=>observeProgress(initial(),invalid,3),TypeError);
 for(const key of ['argumentsHash','sourceHash','resultHash','progressHash'])for(const invalid of [null,0,{},'a'.repeat(63),'A'.repeat(64),'g'.repeat(64)])
  assert.throws(()=>run(initial(),event({[key]:invalid})),TypeError);
 assert.equal({}.polluted,undefined);
 for(const tool of ['constructor','__proto__','a-b_C1'])assert.equal(run(initial(),event({tool})).warning,null);
});

test('malformed state dictionaries and unsafe persisted counts fail closed',()=>{
 const f=fingerprint(event()),goodHash=event().progressHash;
 for(const invalid of [null,undefined,[],42,Object.create(null),Object.create(initial()),{seen:{}},{...initial(),extra:1},
  {seen:[],progressHash:null},{seen:null,progressHash:null},{seen:Object.create(null),progressHash:null},
  {seen:Object.create({[f]:1}),progressHash:goodHash},{seen:{bad:1},progressHash:goodHash},
  {seen:JSON.parse('{"__proto__":1}'),progressHash:goodHash},{seen:{constructor:1},progressHash:goodHash}])
  assert.throws(()=>validateProgressState(invalid),TypeError);
 for(const count of [0,-1,1.5,NaN,Infinity,'1',Number.MAX_SAFE_INTEGER+1])
  assert.throws(()=>validateProgressState({seen:{[f]:count},progressHash:goodHash}),TypeError);
 for(const progressHash of ['',false,0,'A'.repeat(64)])assert.throws(()=>validateProgressState({seen:{},progressHash}),TypeError);
});

test('safe counter boundary, progress reset and unrelated fingerprints avoid arithmetic overflow',()=>{
 const e=event(),f=fingerprint(e),state={seen:{[f]:Number.MAX_SAFE_INTEGER-1},progressHash:e.progressHash};
 const last=run(state);assert.equal(last.state.seen[f],Number.MAX_SAFE_INTEGER);assert.equal(last.warning,null);
 assert.throws(()=>run(last.state),error=>error.name==='OverflowError'&&/overflow/.test(error.message));
 assert.equal(state.seen[f],Number.MAX_SAFE_INTEGER-1);
 const different=run(last.state,event({argumentsHash:hash('new')}));assert.equal(different.state.seen[f],Number.MAX_SAFE_INTEGER);
 const reset=run(last.state,event({progressHash:hash('changed')}));assert.deepEqual(reset.state.seen,{[f]:1});
});

test('warning threshold rejects invalid values before producing a state or warning',()=>{
 for(const threshold of [undefined,null,0,1,-1,2.5,1001,NaN,Infinity,'3',{}])
  assert.throws(()=>observeProgress(initial(),event(),threshold),RangeError);
});
