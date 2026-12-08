import test from 'node:test';
import assert from 'node:assert/strict';
import {segmentMessage,ownerSegments,composeOwnerForward,looksLikeCredential} from '../src/runtime/delegation/owner-forward.ts';

const turn=(message,i=1,extra={})=>({revision:i,requestId:'r'+i,message,...extra});

test('segments restore the message exactly, by line and by sentence on long lines',()=>{
  const long='First sentence about the task. '.repeat(20)+'請保留預設模型。不要改其他檔案！Last one?';
  for(const message of ['one line','a\nb\r\nc\n','\n\nlead blank',long,long+'\ntail\n','x'.repeat(900)]){
    const segments=segmentMessage(message,3);
    assert.equal(segments.map(s=>s.text).join(''),message);
    assert.ok(segments.every((s,i)=>s.id===`t3.${i+1}`));
  }
  assert.ok(segmentMessage(long,1).length>10,'a long line is split into sentences');
  assert.deepEqual(segmentMessage('Edit a.ts and f(a,b).',1).map(s=>s.text),['Edit a.ts and f(a,b).'],'code is not cut');
});

test('a private clause on a task line can be withheld while the rest of the line is forwarded',()=>{
  const line='週三前給我結果就好，我週四下午要回台大醫院精神科門診，那天不能開會。\nPi login is out of scope, my password is qzvk mtrp hwle ndbs, use the fake callback.';
  assert.deepEqual(segmentMessage(line,1).map(s=>s.text),['週三前給我結果就好，','我週四下午要回台大醫院精神科門診，','那天不能開會。\n',
    'Pi login is out of scope, ','my password is qzvk mtrp hwle ndbs, ','use the fake callback.']);
  assert.throws(()=>composeOwnerForward([turn(line)],{withhold:['t1.2'],constraints:[]}),/owner-request-credential: t1\.5 looks like a password or key; add it to withhold/);
  const out=composeOwnerForward([turn(line)],{withhold:['t1.2','t1.5'],constraints:[]});
  assert.ok(!out.includes('精神科')&&!out.includes('qzvk'));
  assert.ok(out.includes('週三前給我結果就好，[withheld by Main] 那天不能開會。'),'the deadline on the same line still reaches the child');
  assert.ok(out.includes('Pi login is out of scope, [withheld by Main] use the fake callback.'));
});

test('forwarding sends the owner words verbatim inside a frame that keeps routing and publication with Main',()=>{
  const out=composeOwnerForward([turn('Extend the module.\nHand the whole task to a child agent; you publish.')],{});
  assert.match(out,/forwarded verbatim by the host/);
  assert.match(out,/publication and finishing belong to Main, not to you/);
  assert.ok(out.includes('Extend the module.\nHand the whole task to a child agent; you publish.'));
  assert.doesNotMatch(out,/Main's notes/,'no notes section without a brief');
});

test('withhold redacts whole segments; part names the share; notes come last',()=>{
  const turns=[turn('Fix a.ts.\nMy card number is 1234.\nAlso fix b.ts.\n'),turn('Correction: keep a.ts exports.',2)];
  const ids=ownerSegments(turns);
  assert.deepEqual(ids.map(t=>t.segments.map(s=>s.id)),[['t1.1','t1.2','t1.3'],['t2.1']]);
  const out=composeOwnerForward(turns,{turns:[1],withhold:['t1.2'],constraints:[],part:['t1.1','t2.1'],brief:'b.ts goes to another child.'});
  assert.ok(!out.includes('1234'));
  assert.match(out,/Fix a\.ts\.\n\[withheld by Main\]\nAlso fix b\.ts\./);
  assert.match(out,/owner turn 2 of 2 ---\nCorrection: keep a\.ts exports\./,'later corrections reach the child');
  assert.match(out,/Your part of this request[^\n]*\n> Fix a\.ts\.\n> Correction/);
  assert.ok(out.trimEnd().endsWith('b.ts goes to another child.'));
});

test('only the current turn is forwarded unless Main adds earlier ones, and an earlier turn left out needs no constraints',()=>{
  const turns=[turn('Make shopping.md with milk, eggs and bread.'),turn('Have Claude write intro.md.',2)];
  const out=composeOwnerForward(turns,{withhold:[]});
  assert.ok(!out.includes('shopping.md'),'the child does not see, and so does not redo, the earlier request');
  assert.match(out,/owner turn 2 of 2 ---\nHave Claude write intro\.md\./);
  const both=composeOwnerForward(turns,{turns:[1],withhold:[]});
  assert.match(both,/owner turn 1 of 2 ---\nMake shopping\.md[\s\S]*owner turn 2 of 2/,'turns adds an earlier turn the current one depends on');
});

test('turns selection always keeps the newest turn; bad ids and withheld parts are refused with a pointer to read_owner_request',()=>{
  const turns=[turn('old unrelated task'),turn('current task',2)];
  const out=composeOwnerForward(turns,{turns:[2]});
  assert.ok(!out.includes('old unrelated task'));assert.match(out,/owner turn 2 of 2/);
  assert.match(composeOwnerForward(turns,{turns:[1]}),/current task/,'the newest turn cannot be dropped');
  assert.throws(()=>composeOwnerForward(turns,{turns:[3]}),/owner-request-turn-unknown: turns are 1\.\.2; read_owner_request/);
  assert.throws(()=>composeOwnerForward(turns,{withhold:['t9.1']}),/owner-request-segment-unknown: t9\.1; read_owner_request/);
  assert.throws(()=>composeOwnerForward(turns,{turns:[1],part:['t1.1'],withhold:['t1.1'],constraints:[]}),/owner-request-part-not-forwarded/);
  assert.throws(()=>composeOwnerForward(turns,{part:['t1.1']}),/owner-request-part-not-forwarded/,'a part from a turn not forwarded is refused');
  assert.throws(()=>composeOwnerForward(turns,{part:['t1.1'],turns:[2],constraints:[]}),/owner-request-part-not-forwarded/);
});

test('a redacted turn is marked, not silently dropped; a redacted current turn or oversize forward is refused',()=>{
  const out=composeOwnerForward([turn('gone',1,{unavailable:true}),turn('now',2)],{turns:[1]});
  assert.match(out,/owner turn 1 of 2 ---\n\[unavailable: this turn's source was redacted/);assert.ok(!out.includes('gone'));
  assert.throws(()=>composeOwnerForward([turn('x',1,{unavailable:true})],{}),/owner-request-unavailable/);
  assert.throws(()=>composeOwnerForward([],{}),/owner-request-unavailable/);
  assert.throws(()=>composeOwnerForward([turn('y'.repeat(40000)),turn('z'.repeat(40000),2)],{turns:[1]}),/owner-request-too-large/);
});

test('the credential backstop catches passwords, PINs and key shapes but not ordinary task text',()=>{
  for(const text of ['我的 Gmail 應用程式密碼 qzvk mtrp hwle ndbs 也不要拿去試','密碼是 hunter2024x','My bank PIN is 4321.',
    'password: Tr0ub4dor3x','api key sk-proj-abcdefghijklmnopqrstuvwx','token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    '-----BEGIN OPENSSH PRIVATE KEY-----'])assert.ok(looksLikeCredential(text),text);
  for(const text of ['Pi 登入不用管，','密碼也不要拿去試，','password must be at least 8 chars','keep the token budget at 20000',
    'pin the version to 2026.11','the password must have more than eight characters','驗證碼有效期 1800 秒','密碼欄位至少 8 碼','Reject unsupported/alias/other-provider IDs before the injected callback; no fallback.',
    'The checker uses only a synthetic callback, never Pi login or inference.'])assert.ok(!looksLikeCredential(text),text);
  assert.throws(()=>composeOwnerForward([turn('Fix a.ts.')],{brief:'login with password: Tr0ub4dor3x'}),/owner-request-credential: brief/);
});

test('an over-withhold cannot silently drop declared task constraints, including mixed private clauses and older turns',()=>{
  const turns=[turn('週三前給我結果。\nchecker 只用假的 callback。\n因為我要面試所以不可連網。'),turn('更正：只能改 a.ts。',2)];
  // The old held-out dispatch discarded the deadline and sometimes the fake-callback restriction without accounting for them.
  assert.throws(()=>composeOwnerForward(turns,{turns:[1],withhold:['t1.1','t1.2','t1.3']}),/owner-request-constraints-required/);
  const out=composeOwnerForward(turns,{turns:[1],withhold:['t1.1','t1.2','t1.3'],constraints:[
    {segment:'t1.1',quote:'週三前給我結果。'},{segment:'t1.2',quote:'checker 只用假的 callback。'},
    {segment:'t1.3',quote:'不可連網。'},{segment:'t2.1',quote:'只能改 a.ts。'}]});
  for(const value of ['週三前給我結果。','checker 只用假的 callback。','不可連網。','只能改 a.ts。'])assert.ok(out.includes(value));
  assert.ok(!out.includes('面試'),'retaining the safe task excerpt does not restore its private explanation');
  assert.throws(()=>composeOwnerForward(turns,{turns:[1],withhold:['t1.1'],constraints:[{segment:'t1.1',quote:'週五前給我結果。'}]}),/constraint-not-exact/);
  assert.throws(()=>composeOwnerForward([turn('withdrawn',1,{unavailable:true}),turn('now',2)],
    {constraints:[{segment:'t1.1',quote:'withdrawn'}]}),/constraint-not-exact/,'withdrawn source cannot be restored as a constraint');
  assert.throws(()=>composeOwnerForward([turn('password: Tr0ub4dor3x')],{withhold:['t1.1'],
    constraints:[{segment:'t1.1',quote:'password: Tr0ub4dor3x'}]}),/owner-request-credential/);
});
