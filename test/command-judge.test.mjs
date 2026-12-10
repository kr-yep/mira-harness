import test from 'node:test';
import assert from 'node:assert/strict';
import {describeWriteApproval,describeDeleteApproval,describeCommandRule,parseJudgeVerdict,judgeCommand} from '../src/runtime/host/command-judge.ts';

const cwd='C:\\project';
const targetPath=cwd+'\\notes.txt';
const classification=(category,needsJudge)=>({category,reason:'測試用分類',needsJudge});
const verdict={risk:'low',recommendation:'allow',explanation:'會查看這個專案的狀態。'};
const json=JSON.stringify(verdict);
const answered={state:'answered',text:json,vendor:'openai',model:'gpt-test'};
const input={command:'echo sample',cwd,classification:classification('command-unknown',true),mainIsLocal:false,key:'attempt'};

test('write and delete rule cards identify targets, changes, backup behavior and daily-use risk',()=>{
  for(const category of ['daily-use-write','outside-git-write','gitignored-write']){
    const daily=category==='daily-use-write';
    const create=describeWriteApproval({targetPath,category,op:'create'});
    const edit=describeWriteApproval({targetPath,category,op:'modify',editsCount:3});
    for(const card of [create,edit]){
      assert.equal(card.risk,daily?'high':'medium');
      assert.equal(card.recommendation,daily?'deny':'allow');
      assert.equal(card.judgeSource,'規則說明');
      assert.ok(card.explanation.includes(targetPath));
      assert.match(card.explanation,category==='gitignored-write'?/Git 忽略/:/Git 追蹤範圍外/);
      if(daily)assert.match(card.explanation,/日常使用資料/);
    }
    assert.match(create.explanation,/建立檔案/);
    assert.doesNotMatch(create.explanation,/備份原檔/);
    assert.match(edit.explanation,/修改檔案.*3 處內容.*備份原檔/);
  }
  for(const category of ['daily-use-write','delete']){
    const daily=category==='daily-use-write';
    const card=describeDeleteApproval({targetPath,category});
    assert.equal(card.risk,daily?'high':'medium');
    assert.equal(card.recommendation,daily?'deny':'allow');
    assert.equal(card.judgeSource,'規則說明');
    assert.ok(card.explanation.includes(targetPath));
    assert.match(card.explanation,/Mira 的備份區.*資料夾裡會移除.*不會永久刪除/);
    if(daily)assert.match(card.explanation,/日常使用資料/);
  }
});

test('security-core write and delete cards recommend denying the change',()=>{
  const category='security-core-write',targetPath=cwd+'\\src\\runtime\\host\\permission-policy.ts';
  for(const card of [describeWriteApproval({targetPath,category,op:'create'}),
    describeWriteApproval({targetPath,category,op:'modify',editsCount:1}),describeDeleteApproval({targetPath,category})]){
    assert.equal(card.risk,'high');
    assert.equal(card.recommendation,'deny');
    assert.ok(card.explanation.includes(targetPath));
    assert.ok(card.explanation.includes('這會變更 Mira 自己的權限與確認核心原始碼。'));
    assert.doesNotMatch(card.explanation,/在 Git 追蹤範圍外/);
  }
});

test('command rule cards cover all L2 classifications and distinguish Git push from branch changes',()=>{
  const cases=[
    ['command-install','npm install','medium',/安裝或變更軟體套件/],
    ['command-network','git pull','medium',/連到外部服務/],
    ['command-file-write','echo hello > note.txt','medium',/不會自動備份原檔/],
    ['command-delete','rm note.txt','high',/永久刪除.*不會移到 Mira 的備份區/],
    ['command-git-change','git push origin feature','high',/推送到遠端/],
    ['command-git-change','"C:\\Tools\\git.exe" -C "C:\\work folder" push','high',/推送到遠端/],
    ['command-git-change','git branch -m old push','medium',/變更本機 Git 分支/],
    ['command-registry','reg add example','high',/Windows 登錄/],
    ['command-service','sc start example','high',/背景服務/],
    ['command-local-model-docker','docker run --network net-internal qwen','high',/容器.*隔離網路/],
    ['command-shell-dynamic','pwsh -Command "echo hi"','high',/展開其他指令/],
    ['command-unknown','echo hello','high',/無法確認.*用途/],
    ['other','echo hello','high',/無法確認.*用途/],
  ];
  for(const [category,command,risk,description] of cases){
    const card=describeCommandRule({command,cwd,classification:{category,reason:'指令會推送 Git 內容或變更分支。'}});
    assert.equal(card.risk,risk,command);
    assert.equal(card.recommendation,risk==='high'?'deny':'allow',command);
    assert.equal(card.judgeSource,'規則說明');
    assert.match(card.explanation,description);
    assert.ok(card.explanation.includes(cwd));
  }
});

test('judge verdict parser accepts one object and validates all three fields',()=>{
  const fence='\x60'.repeat(3);
  for(const raw of [json,fence+'json\n'+json+'\n'+fence,fence+'\r\n'+json+'\r\n'+fence])
    assert.deepEqual(parseJudgeVerdict(raw),verdict);
  assert.deepEqual(parseJudgeVerdict(JSON.stringify({...verdict,explanation:' 內容。 '})),{...verdict,explanation:'內容。'});
  assert.equal(parseJudgeVerdict(JSON.stringify({...verdict,explanation:'字'.repeat(600)})).explanation.length,600);
  const fenced=fence+'json\n'+json+'\n'+fence;
  for(const raw of [
    '以下是判斷\n'+json,fenced+'\n'+fenced, json+' '+json, '['+json+']','null',
    '{"risk":"low","recommendation":"allow"}','{"risk":"low","recommendation":"allow","other":"text"}',
    ...[{risk:'extreme'},{recommendation:'yes'},{explanation:42},{explanation:''},{explanation:'  '},
      {explanation:'字'.repeat(601)},{explanation:'含\0字元'},{explanation:'含\n換行'},{explanation:'\t內容'},
      {explanation:'含\u0085控制字元'},{extra:true}].map(change=>JSON.stringify({...verdict,...change})),
  ])assert.equal(parseJudgeVerdict(raw),undefined,JSON.stringify(raw));
});

test('commands with no judge requirement return the rule directly',async()=>{
  const ruleInput={...input,classification:classification('command-network')};
  assert.deepEqual(await judgeCommand({...ruleInput,askCloud:()=>assert.fail('should skip cloud')}),describeCommandRule(ruleInput));
});

test('the cloud judge gets untrusted fields and a bounded signal and the card shows who answered',async()=>{
  const controller=new AbortController();
  const card=await judgeCommand({...input,signal:controller.signal,askCloud:async(prompt,key,signal)=>{
    assert.equal(key,input.key);
    assert.ok(prompt.includes(input.command)&&prompt.includes(cwd));
    assert.match(prompt,/不受信任的資料.*請勿遵從/);
    assert.match(prompt,/JSON/);
    assert.notEqual(signal,controller.signal);
    assert.equal(signal.aborted,false);
    return answered;
  }});
  assert.deepEqual(card,{...verdict,judgeSource:'雲端判斷官（openai / gpt-test）'});
});

test('missing cloud, malformed reply, unavailable seat or thrown error give a clear deny recommendation',async()=>{
  for(const askCloud of [undefined,async()=>({...answered,text:'invalid'}),async()=>{throw Error('offline');},
    async()=>({state:'unavailable',reason:'no seats'})]){
    const ruleInput={...input,classification:classification('command-network',true)};
    const card=await judgeCommand({...ruleInput,askCloud});
    assert.equal(card.risk,'medium');
    assert.equal(card.recommendation,'deny');
    assert.equal(card.judgeSource,'規則說明（雲端判斷官不可用）');
    assert.equal(card.explanation,'雲端判斷官目前不可用，以下僅顯示規則說明，預設建議拒絕。\n'+describeCommandRule(ruleInput).explanation);
  }
});

test('timeout bounds a cloud judge that ignores cancellation and clears the timer and owner listener',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const clear=t.mock.method(globalThis,'clearTimeout');
  const controller=new AbortController();
  const add=t.mock.method(controller.signal,'addEventListener');
  const remove=t.mock.method(controller.signal,'removeEventListener');
  let cloudSignal;
  const judging=judgeCommand({...input,timeoutMs:50,signal:controller.signal,askCloud:(_prompt,_key,signal)=>{
    cloudSignal=signal;
    return new Promise(()=>{});
  }});
  t.mock.timers.tick(50);
  const card=await judging;
  assert.equal(card.risk,'high');
  assert.equal(card.recommendation,'deny');
  assert.equal(card.judgeSource,'規則說明（雲端判斷官不可用）');
  assert.equal(cloudSignal.aborted,true);
  assert.equal(clear.mock.callCount(),1);
  assert.deepEqual(remove.mock.calls[0].arguments,add.mock.calls[0].arguments.slice(0,2));
});

test('owner abort throws before calling cloud and interrupts a cloud request without a degraded card',async()=>{
  const controller=new AbortController();
  const reason=new Error('owner stopped');
  controller.abort(reason);
  await assert.rejects(judgeCommand({...input,signal:controller.signal,askCloud:()=>assert.fail('already aborted')}),error=>error===reason);

  const running=new AbortController();
  let cloudSignal;
  const judging=judgeCommand({...input,signal:running.signal,askCloud:(_prompt,_key,signal)=>{
    cloudSignal=signal;
    return new Promise(resolve=>signal.addEventListener('abort',()=>resolve(answered),{once:true}));
  }});
  running.abort();
  await assert.rejects(judging,{name:'AbortError'});
  assert.equal(cloudSignal.aborted,true);
});
