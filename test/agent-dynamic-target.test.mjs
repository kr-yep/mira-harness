import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {ApprovalGate} from '../src/runtime/host/approval-gate.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {readPermissionAudit} from '../src/runtime/main/machine-tools.ts';

const fakePi=fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs',import.meta.url));
const model='openai-codex/gpt-6.1-sol:medium',reviewModel='openai-codex/gpt-6.1-sol:high';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const start=(targetDir,files)=>call('start_agent',{agent:'openai',model,withhold:[],targetDir,files});
const collect=({requestId})=>call('collect_agent',{requestId,waitMs:20000});
const apply=({requestId},paths)=>call('apply_agent_files',{requestId,...(paths?{paths}:{})});
const lastTool=c=>c.messages.findLast(m=>m.role==='toolResult');
const result=c=>{
  const message=lastTool(c);
  assert.equal(message.isError,false,JSON.stringify(message));
  return JSON.parse(message.content.find(b=>b.type==='text').text);
};
const toolError=(c,pattern)=>{
  const message=lastTool(c);
  assert.equal(message.isError,true,JSON.stringify(message));
  assert.match(message.content.find(b=>b.type==='text').text,pattern);
};
const put=(path,content)=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,content);return path;};

async function fixture(t,{edit='paper.tex=版本 {turn}\n',permissions={},reviewer=false,verdict,approval,modes}={}){
  const temp=mkdtempSync(join(tmpdir(),'mira-agent-target-'));
  const root=realpathSync.native(temp),workspace=join(root,'workspace'),target=join(root,'project'),state=join(root,'main');
  mkdirSync(target);
  put(join(workspace,'legacy.md'),'workspace original\n');
  const promptLog=join(root,'prompts.jsonl');
  const env={FAKE_PI_EDIT:edit,FAKE_PI_PROMPT_OUT:promptLog,FAKE_PI_VERDICT:verdict};
  const originalEnv=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  for(const [key,value] of Object.entries(env)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  let main;
  t.after(async()=>{
    try{await main?.close();}
    finally{
      for(const [key,value] of Object.entries(originalEnv)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
      assert.ok(resolve(temp).startsWith(resolve(tmpdir())+sep+'mira-agent-target-'));
      rmSync(temp,{recursive:true,force:true});
    }
  });
  const faux=fauxProvider({api:'target-test',tokensPerSecond:0}),models=createModels();
  models.setProvider(faux.provider);
  const cards=[];
  const gate=approval?new ApprovalGate({defaultTimeoutMs:3000,onUpdate:(workId,pending)=>{
    const card=pending[0];if(!card)return;
    cards.push(card);
    queueMicrotask(()=>gate.resolve(workId,card.id,approval(card)));
  }}):undefined;
  const expiresAt=Date.now()+180000;
  const destinationPolicy=typeof permissions==='function'?permissions(target):permissions;
  const route={route:'pi-agent',kind:'pi',executable:process.execPath,prefixArgs:[fakePi],stateDir:join(root,'worker'),
    loopChecks:['document-format'],maxRepairs:0,...(reviewer?{reviewer:{route:'pi-review',model:reviewModel}}:{}),
    grant:{id:'drafter',expiresAt,maxCalls:16,timeoutMs:30000,cwd:workspace,models:{[model]:'openai'},
      candidateWorkspace:{root:join(root,'candidates'),sources:['legacy.md']}}};
  main=await openMain({
    directory:state,workId:'work',models,authorize:async()=>({apiKey:'offline'}),
    grant:{id:'target-test',provider:'faux',model:'faux-1',expiresAt,maxCalls:100},sources:[],
    workspace:{root:workspace,files:['legacy.md'],writablePaths:['legacy.md'],execution:'trusted-local',
      checks:[{id:'document-format',description:'Workspace-only check',executable:process.execPath,timeoutMs:5000,
        args:['-e',"process.exit(require('node:fs').existsSync('legacy.md')?0:97)"]}]},
    permissions:{readRoots:[root],homeDir:root,gitRunner:()=>({inWorkTree:false}),...destinationPolicy},
    conversationModes:modes,approvalGate:gate,
    agentRoutes:[route,...(reviewer?[{...route,route:'pi-review',reviewer:undefined,loopChecks:[],stateDir:join(root,'review'),
      grant:{...route.grant,id:'reviewer',models:{[reviewModel]:'openai'}}}]:[])],approveAgent:()=>true,
  });
  let seq=0;
  return {root,target,workspace,state,cards,promptLog,
    async run(responses){
      faux.setResponses(responses);
      const outcome=await main.run('request-'+(++seq),'Edit the selected project files.');
      assert.equal(outcome.state,'answered',JSON.stringify(outcome));
      assert.match(outcome.message,/^(?:Published|Stopped)\.$/);
    },
    audit:()=>readPermissionAudit(join(state,'permission-audit.jsonl'),'work',100),
    packet(requestId){
      const db=new DatabaseSync(join(state,'agy.sqlite.pi-agent.sessions.sqlite'),{readOnly:true});
      try{return db.prepare('SELECT files,sources FROM source_packets WHERE id=?').get(requestId);}
      finally{db.close();}
    },
  };
}

test('an actual Git project uses UTF-8 sources, skips workspace checks, and publishes a reviewed follow-up with an L1 backup',async t=>{
  const f=await fixture(t,{permissions:{gitRunner:undefined},reviewer:true});
  execFileSync('git',['init','-q',f.target]);
  const tex=put(join(f.target,'paper.tex'),'\uFEFF初稿\n'),py=put(join(f.target,'helpers.py'),'# 工具\n');
  execFileSync('git',['-C',f.target,'add','--','paper.tex','helpers.py']);
  let initial,followUp,published;
  await f.run([start(f.target,['paper.tex','helpers.py']),c=>{initial=result(c);return collect(initial);},c=>{
    const done=result(c);
    assert.equal(done.state,'completed');
    assert.match(done.response,/Checks: none configured\. Review: approved by /);
    assert.deepEqual(done.files,['helpers.py','paper.tex']);
    assert.equal(readFileSync(tex,'utf8'),'\uFEFF初稿\n');
    return call('message_agent',{requestId:initial.requestId,withhold:[],brief:'Use the second version.'});
  },c=>{followUp=result(c);return collect(followUp);},c=>{
    const done=result(c);
    assert.equal(done.state,'completed');
    assert.match(done.response,/Checks: none configured\. Review: approved by /);
    return apply(followUp);
  },c=>{published=result(c);return fauxAssistantMessage('Published.');}]);
  assert.equal(f.packet(initial.requestId).files,JSON.stringify({targetDir:f.target,files:['paper.tex','helpers.py']}));
  assert.equal(JSON.parse(f.packet(initial.requestId).sources).find(source=>source.path==='helpers.py').content,'# 工具\n');
  assert.deepEqual(published.written,['paper.tex']);
  assert.equal(published.targetDir,f.target);
  assert.equal(readFileSync(tex,'utf8'),'版本 2\n');
  assert.equal(readFileSync(py,'utf8'),'# 工具\n');
  assert.equal(readFileSync(published.backups['paper.tex'],'utf8'),'\uFEFF初稿\n');
  assert.equal(readFileSync(join(f.workspace,'legacy.md'),'utf8'),'workspace original\n');
  assert.deepEqual(f.audit().map(({tool,tier,outcome,backupPath})=>({tool,tier,outcome,backupPath})),[
    {tool:'apply_agent_files',tier:'L1',outcome:'success',backupPath:published.backups['paper.tex']},
  ]);
  const prompts=readFileSync(f.promptLog,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(prompts.filter(text=>text.startsWith('You are an independent reviewer')).length,2);
});

test('without targetDir the workspace still checks and publishes and source_packets retains the old array',async t=>{
  const f=await fixture(t,{edit:'legacy.md=workspace changed\n'});
  let ticket;
  await f.run([call('start_agent',{agent:'openai',model,withhold:[],files:['legacy.md']}),
    c=>{ticket=result(c);return collect(ticket);},c=>{
      assert.match(result(c).response,/Checks: passed\./);
      return apply(ticket);
    },c=>{
      assert.deepEqual(result(c).written,['legacy.md']);
      return fauxAssistantMessage('Published.');
    }]);
  assert.equal(f.packet(ticket.requestId).files,'["legacy.md"]');
  assert.equal(readFileSync(join(f.workspace,'legacy.md'),'utf8'),'workspace changed\n');
  assert.deepEqual(f.audit(),[]);
});

test('targetDir without an explicit files list cannot launch an empty candidate',async t=>{
  const f=await fixture(t);
  let toolResult;
  await f.run([call('start_agent',{agent:'openai',model,withhold:[],targetDir:f.target}),c=>{
    toolResult=lastTool(c);
    return fauxAssistantMessage('Stopped.');
  }]);
  assert.equal(toolResult?.isError,true);
  assert.match(toolResult.content.find(b=>b.type==='text').text,
    /^\[error\] agent-target-files-required: when targetDir is set, pass files \(relative paths to copy into the candidate\) or pass files: \[\] only for new-file tasks$/m);
  assert.equal(existsSync(f.promptLog),false);
});

test('an untracked target requires approval and a denied batch leaves the original for an approved retry',async t=>{
  let decision='deny';
  const f=await fixture(t,{approval:()=>decision});
  const tex=put(join(f.target,'paper.tex'),'original');
  let ticket;
  await f.run([start(f.target,['paper.tex']),c=>{ticket=result(c);return collect(ticket);},
    c=>{assert.equal(result(c).state,'completed');return apply(ticket);},
    c=>{
      toolError(c,/denied/);
      assert.equal(readFileSync(tex,'utf8'),'original');
      decision='allow-once';
      return apply(ticket);
    },c=>{
      assert.equal(readFileSync(result(c).backups['paper.tex'],'utf8'),'original');
      return fauxAssistantMessage('Published.');
    }]);
  assert.equal(readFileSync(tex,'utf8'),'版本 1\n');
  assert.deepEqual(f.audit().map(({tier,outcome})=>[tier,outcome]),[['L2','denied'],['L2','success']]);
  assert.equal(f.cards.length,2);
  assert.equal(f.cards[0].title,'允許寫入子代理的檔案變更？');
  assert.match(f.cards[0].explanation,/會修改檔案.*先備份原檔/);
  assert.equal(f.cards[0].scopeKey,'machine-write:'+tex);
});

test('a completed candidate with a rejected review cannot publish',async t=>{
  const f=await fixture(t,{reviewer:true,verdict:'{"verdict":"changes-requested","feedback":"Fix the draft."}',
    permissions:{gitRunner:()=>({inWorkTree:true})}});
  const tex=put(join(f.target,'paper.tex'),'original');
  await f.run([start(f.target,['paper.tex']),c=>collect(result(c)),c=>{
    const done=result(c);
    assert.equal(done.state,'completed');
    assert.match(done.response,/Checks: none configured\. Review: changes requested/);
    return apply(done);
  },c=>{
    const refused=result(c);
    assert.equal(refused.ok,false);
    assert.equal(refused.review.state,'not-reviewed');
    return fauxAssistantMessage('Stopped.');
  }]);
  assert.equal(readFileSync(tex,'utf8'),'original');
});

test('security-core writes in full-auto receive a single-use high-risk confirmation',async t=>{
  const relativePath='src/runtime/host/permission-policy.ts';
  const f=await fixture(t,{edit:relativePath+'=changed',permissions:{defaultMode:'full-auto'},approval:()=>'deny'});
  const original=put(join(f.target,relativePath),'original');
  await f.run([start(f.target,[relativePath]),c=>collect(result(c)),c=>apply(result(c)),c=>{
    toolError(c,/denied/);return fauxAssistantMessage('Stopped.');
  }]);
  const [card]=f.cards;
  assert.equal(card.risk,'high');assert.equal(card.recommendation,'deny');assert.equal(card.scopeKey,undefined);
  assert.match(card.explanation,/權限與確認核心/);assert.doesNotMatch(card.explanation,/在 Git 追蹤範圍外/);
  assert.equal(readFileSync(original,'utf8'),'original');
});

test('traversal, forbidden names, a junction escape, credentials, protected paths and host state cannot seed a candidate',async t=>{
  const f=await fixture(t,{permissions:target=>({protectedPaths:[join(target,'restricted')]})});
  const credential=join(f.root,'.ssh');
  put(join(credential,'dummy.txt'),'fake');
  put(join(f.target,'restricted','test.tex'),'protected');
  put(join(f.state,'canary.txt'),'state');
  put(join(f.root,'outside','test.tex'),'outside');
  put(join(f.target,'nul.bib'),Buffer.from([65,0,66]));
  put(join(f.target,'invalid.rs'),Buffer.from([0xff]));
  symlinkSync(join(f.root,'outside'),join(f.target,'alias'),process.platform==='win32'?'junction':'dir');
  const refused=[{root:credential,files:[],error:/permission-denied/},{root:f.state,files:[],error:/permission-denied/},
    {root:f.root,files:['main/canary.txt'],error:/permission-denied/},
    {root:f.target,files:['restricted/test.tex'],error:/permission-denied/},
    {root:f.target,files:['nul.bib'],error:/agent-source-not-text/},
    {root:f.target,files:['invalid.rs'],error:/UTF-8/i},
    ...['../outside/test.tex','alias/test.tex','.env','.Env.local','.git/config','.npmrc'].map(path=>
      ({root:f.target,files:[path],error:/agent-file-outside-target/}))];
  await f.run([start(refused[0].root,refused[0].files),...refused.map(({error},i)=>c=>{
    toolError(c,error);
    const next=refused[i+1];
    return next?start(next.root,next.files):fauxAssistantMessage('Stopped.');
  })]);
  assert.equal(existsSync(f.promptLog),false);
});

for(const name of ['.env.local','.npmrc','restricted.tex'])test('a candidate cannot publish '+name,async t=>{
  const f=await fixture(t,{edit:name+'=candidate bytes',permissions:target=>({protectedPaths:[join(target,'restricted.tex')]})});
  await f.run([start(f.target,[]),c=>collect(result(c)),c=>{
    const done=result(c);assert.equal(done.state,'completed');return apply(done,[name]);
  },c=>{
    toolError(c,name==='restricted.tex'?/permission-denied/:/agent-file-outside-target/);
    return fauxAssistantMessage('Stopped.');
  }]);
  assert.equal(existsSync(join(f.target,name)),false);
  if(name==='restricted.tex')assert.equal(f.audit()[0].tier,'L3');
});

test('plan mode audits a denial and publishes no change',async t=>{
  const f=await fixture(t,{permissions:{defaultMode:'plan',gitRunner:()=>({inWorkTree:true})}});
  const tex=put(join(f.target,'paper.tex'),'original');
  await f.run([start(f.target,['paper.tex']),c=>collect(result(c)),c=>apply(result(c)),c=>{
    toolError(c,/permission-denied/);return fauxAssistantMessage('Stopped.');
  }]);
  assert.equal(readFileSync(tex,'utf8'),'original');
  assert.deepEqual(f.audit().map(({mode,outcome})=>[mode,outcome]),[['plan','denied']]);
});

test('a new-file collision refuses the whole batch before modifying an existing file',async t=>{
  const f=await fixture(t,{permissions:{gitRunner:()=>({inWorkTree:true})}});
  const tex=put(join(f.target,'paper.tex'),'original'),md=join(f.target,'note.md');
  process.env.FAKE_PI_COPY_MARKDOWN=put(join(f.root,'draft.md'),'draft');
  t.after(()=>{delete process.env.FAKE_PI_COPY_MARKDOWN;});
  await f.run([start(f.target,['paper.tex']),c=>collect(result(c)),c=>{
    const done=result(c);assert.equal(done.state,'completed');put(md,'created by the owner');return apply(done,['paper.tex','note.md']);
  },c=>{toolError(c,/agent-file-conflict/);return fauxAssistantMessage('Stopped.');}]);
  assert.equal(readFileSync(md,'utf8'),'created by the owner');
  assert.equal(readFileSync(tex,'utf8'),'original');
  assert.deepEqual(f.audit(),[]);
});

test('a new extensionless text file is written exclusively and has no original to back up',async t=>{
  const f=await fixture(t,{edit:'constructor=created',permissions:{gitRunner:()=>({inWorkTree:true})}});
  await f.run([start(f.target,[]),c=>collect(result(c)),c=>apply(result(c)),c=>{
    const published=result(c);
    assert.deepEqual(published.written,['constructor']);
    assert.deepEqual(published.backups,{});
    return fauxAssistantMessage('Published.');
  }]);
  assert.equal(readFileSync(join(f.target,'constructor'),'utf8'),'created');
  assert.equal(f.audit()[0].backupPath,undefined);
});

test('an owner edit during confirmation invalidates the candidate baseline',async t=>{
  let tex;
  const f=await fixture(t,{approval:()=>{writeFileSync(tex,'new owner version');return 'allow-once';}});
  tex=put(join(f.target,'paper.tex'),'original');
  await f.run([start(f.target,['paper.tex']),c=>collect(result(c)),c=>apply(result(c)),c=>{
    toolError(c,/agent-file-conflict/);return fauxAssistantMessage('Stopped.');
  }]);
  assert.equal(readFileSync(tex,'utf8'),'new owner version');
  assert.equal(f.cards.length,1);
  assert.deepEqual(f.audit(),[]);
});

test('switching to plan mode while awaiting confirmation blocks an otherwise approved write',async t=>{
  let permissionMode='default';
  const f=await fixture(t,{modes:()=>({privacy:false,discussion:false,permissionMode}),
    approval:()=>{permissionMode='plan';return 'allow-once';}});
  const tex=put(join(f.target,'paper.tex'),'original');
  await f.run([start(f.target,['paper.tex']),c=>collect(result(c)),c=>apply(result(c)),c=>{
    toolError(c,/permission-denied/);return fauxAssistantMessage('Stopped.');
  }]);
  assert.equal(readFileSync(tex,'utf8'),'original');
  assert.deepEqual(f.audit().map(({mode,outcome})=>[mode,outcome]),[['plan','denied']]);
});
