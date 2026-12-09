import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {ApprovalGate} from '../src/runtime/host/approval-gate.ts';
import {executeWorkspaceCommand,sanitizeWorkspaceEnv,workspaceCommandExtension} from '../src/runtime/main/workspace-command.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
import {validateImageFetchConfig} from '../src/runtime/web/image-fetch.ts';

const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const say=text=>fauxAssistantMessage(text,{stopReason:'stop'});
const lastToolText=c=>c.messages.findLast(m=>m.role==='toolResult')?.content?.find(b=>b.type==='text')?.text??'';

test('ApprovalGate handles allow-once, work-isolated conversation grants, deny, timeout, abort, and cancelWork',async()=>{
  const updates=[];
  const gate=new ApprovalGate({onUpdate:(workId,items)=>updates.push({workId,count:items.length})});

  const p1=gate.request({workId:'w1',kind:'fetch-image-domain',title:'允許網域',detail:'cdn.example.com',scopeKey:'fetch-image-domain:cdn.example.com'});
  const pending=gate.pendingFor('w1');
  assert.equal(pending.length,1);
  assert.equal(pending[0].tier,'L2');
  for(const field of ['risk','explanation','recommendation','judgeSource'])assert.equal(Object.hasOwn(pending[0],field),false);
  assert.equal(gate.resolve('other',pending[0].id,'allow-once'),false);
  assert.equal(gate.resolve('w1',pending[0].id,'allow-once'),true);
  assert.equal(await p1,'approved');
  assert.equal(gate.pendingFor('w1').length,0);

  // Repeating allow-once does not persist grant; allow-conversation persists only for w1.
  const p2=gate.request({workId:'w1',kind:'fetch-image-domain',title:'允許網域',detail:'cdn.example.com',scopeKey:'fetch-image-domain:cdn.example.com'});
  const id2=gate.pendingFor('w1')[0].id;
  assert.equal(gate.resolve('w1',id2,'allow-conversation'),true);
  assert.equal(await p2,'approved');
  assert.equal(await gate.request({workId:'w1',kind:'fetch-image-domain',title:'允許網域',detail:'cdn.example.com',scopeKey:'fetch-image-domain:cdn.example.com'}),'approved');

  const pOther=gate.request({workId:'w2',kind:'fetch-image-domain',title:'允許網域',detail:'cdn.example.com',scopeKey:'fetch-image-domain:cdn.example.com'});
  assert.equal(gate.pendingFor('w2').length,1);
  assert.equal(gate.resolve('w2',gate.pendingFor('w2')[0].id,'deny'),true);
  assert.equal(await pOther,'denied');

  assert.equal(await gate.request({workId:'w1',kind:'workspace-command',title:'超時',detail:'echo 1',timeoutMs:100}),'timeout');

  const ac=new AbortController();
  const pAbort=gate.request({workId:'w1',kind:'workspace-command',title:'中止',detail:'echo 2',signal:ac.signal});
  ac.abort();
  assert.equal(await pAbort,'aborted');

  const pCancel=gate.request({workId:'w1',kind:'workspace-command',title:'取消',detail:'echo 3'});
  gate.cancelWork('w1');
  assert.equal(await pCancel,'aborted');
  assert.ok(updates.length>=4);
});

test('ApprovalGate carries judge metadata and publishes it without deciding for the owner',async()=>{
  const updates=[];
  const gate=new ApprovalGate({onUpdate:(_workId,items)=>updates.push(items)});
  const summary={risk:'high',explanation:'會永久刪除指定檔案。',recommendation:'deny',judgeSource:'規則說明'};
  const outcome=gate.request({workId:'w',kind:'machine-command',title:'允許指令？',detail:'rm sample.txt',...summary});
  const [card]=gate.pendingFor('w');
  for(const [field,value] of Object.entries(summary))assert.equal(card[field],value);
  assert.deepEqual(updates,[[card]]);
  assert.equal(gate.resolve('w',card.id,'allow-once'),true);
  assert.equal(await outcome,'approved');

  const legacy=gate.request({workId:'w',kind:'workspace-command',title:'允許指令？',detail:'echo ok'});
  const [legacyCard]=gate.pendingFor('w');
  for(const field of Object.keys(summary))assert.equal(Object.hasOwn(legacyCard,field),false);
  assert.equal(gate.resolve('w',legacyCard.id,'deny'),true);
  assert.equal(await legacy,'denied');
});

test('sanitizeWorkspaceEnv strips host secrets while preserving standard OS environment vars',()=>{
  const cleaned=sanitizeWorkspaceEnv({
    PATH:'/usr/bin',
    SystemRoot:'C:\\Windows',
    OPENAI_API_KEY:'sk-secret',
    ANTHROPIC_BASE_URL:'https://x',
    GEMINI_KEY:'gm',
    LLAMA_API_KEY:'llama-secret',
    VLLM_KEY:'vllm',
    MIRA_TOKEN:'mira',
    CUSTOM_API_KEY:'custom',
    AUTH_TOKEN:'tok',
    SAFE_VAR:'ok',
  });
  assert.equal(cleaned.PATH,'/usr/bin');
  assert.equal(cleaned.SystemRoot,'C:\\Windows');
  assert.equal(cleaned.SAFE_VAR,'ok');
  for(const secret of ['OPENAI_API_KEY','ANTHROPIC_BASE_URL','GEMINI_KEY','LLAMA_API_KEY','MIRA_TOKEN','CUSTOM_API_KEY','AUTH_TOKEN']){
    assert.equal(Object.hasOwn(cleaned,secret),false,secret);
  }
});

test('workspaceCommandExtension executes approved command in workspaceRoot without leaked secrets and blocks denied ones',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-cmd-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const ws=join(dir,'workspace');
  mkdirSync(join(ws,'documents'),{recursive:true});

  const gate=new ApprovalGate();
  let executedCount=0;
  const ext=workspaceCommandExtension({
    workspaceRoot:ws,
    workId:'w1',
    approvalGate:gate,
    guard:()=>{},
    execute:async opts=>{executedCount++;return executeWorkspaceCommand(opts);},
  });
  const tool=ext.tools.find(item=>item.name==='run_workspace_command');
  assert.ok(tool);

  const prevSecret=process.env.MIRA_TEST_SECRET;
  process.env.MIRA_TEST_SECRET='should-never-leak';
  t.after(()=>{if(prevSecret===undefined)delete process.env.MIRA_TEST_SECRET;else process.env.MIRA_TEST_SECRET=prevSecret;});

  const deniedRun=tool.execute({command:`"${process.execPath}" -e "console.log('nope')"`},null,{});
  await new Promise(r=>setTimeout(r,20));
  const deniedApproval=gate.pendingFor('w1')[0];
  assert.equal(deniedApproval.scopeKey,undefined,'workspace commands must require explicit approval every time');
  gate.resolve('w1',deniedApproval.id,'deny');
  const deniedOut=JSON.parse((await deniedRun).output[0].text);
  assert.equal(deniedOut.ok,false);
  assert.equal(deniedOut.error,'workspace-command-denied');
  assert.equal(executedCount,0);

  const cmd=process.platform==='win32'
    ?`& '${process.execPath}' -e "console.log(JSON.stringify({cwd:process.cwd(),secret:process.env.MIRA_TEST_SECRET??null}))"`
    :`'${process.execPath}' -e "console.log(JSON.stringify({cwd:process.cwd(),secret:process.env.MIRA_TEST_SECRET??null}))"`;
  const approvedRun=tool.execute({command:cmd},null,{});
  await new Promise(r=>setTimeout(r,20));
  const approvedApproval=gate.pendingFor('w1')[0];
  gate.resolve('w1',approvedApproval.id,'allow-once');
  const approvedOut=JSON.parse((await approvedRun).output[0].text);
  assert.equal(approvedOut.ok,true,approvedOut.stderr);
  assert.equal(approvedOut.exitCode,0);
  const parsed=JSON.parse(approvedOut.stdout.trim());
  assert.equal(parsed.cwd.toLowerCase(),ws.toLowerCase());
  assert.equal(parsed.secret,null);
  assert.equal(executedCount,1);
});

test('openMain handles L2 approval for non-allowlisted fetch_image domains while preserving L3 private-IP blocking',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-main-approval-'));
  const ws=join(dir,'workspace');
  mkdirSync(join(ws,'documents','images'),{recursive:true});
  writeFileSync(join(ws,'README.md'),'hi\n');
  writeFileSync(join(ws,'documents','notes.md'),'notes\n');

  const fakeMcp=join(dir,'fake-image-fetch-mcp.mjs');
  writeFileSync(fakeMcp,`
import {createInterface} from 'node:readline';
const rl=createInterface({input:process.stdin,crlfDelay:Infinity});
rl.on('line',line=>{
  if(!line.trim())return;
  const req=JSON.parse(line);
  if(req.method==='initialize'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fake',version:'1.0'}}})+'\\n');return;}
  if(req.method==='tools/list'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{tools:[{name:'fetch_image',description:'fetch',inputSchema:{type:'object',properties:{url:{type:'string'},filename:{type:'string'}},required:['url','filename']}}]}})+'\\n');return;}
  if(req.method==='tools/call'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{isError:true,content:[{type:'text',text:'image-domain-not-allowed'}]}})+'\\n');return;}
});
`);

  let seen127Requests=0;
  const gate=new ApprovalGate({onUpdate:(workId,items)=>{
    for(const item of items){
      if(item.detail.includes('deny.example.com'))gate.resolve(workId,item.id,'deny');
      else if(item.detail.includes('127.0.0.1')){seen127Requests++;gate.resolve(workId,item.id,'allow-conversation');}
    }
  }});

  const faux=fauxProvider({api:'approval-main-test',tokensPerSecond:0});
  const models=createModels();models.setProvider(faux.provider);
  faux.setResponses([
    ()=>call('mcp_image_fetch_fetch_image',{url:'https://deny.example.com/pic.png',filename:'denied.png'}),
    c=>{
      assert.match(lastToolText(c),/image-domain-approval-denied/);
      return call('mcp_image_fetch_fetch_image',{url:'http://127.0.0.1:8080/internal.png',filename:'ssrf.png'});
    },
    c=>{
      assert.match(lastToolText(c),/web-url-not-public/);
      return call('mcp_image_fetch_fetch_image',{url:'http://127.0.0.1:8080/internal2.png',filename:'ssrf2.png'});
    },
    c=>{
      assert.match(lastToolText(c),/web-url-not-public/);
      return say('blocked cleanly');
    },
  ]);

  const imageFetch=validateImageFetchConfig({enabled:true,allowedDomains:['upload.wikimedia.org']});
  let main;
  t.after(async()=>{await main?.close();rmSync(dir,{recursive:true,force:true});});
  main=await openMain({
    directory:join(dir,'main'),
    workId:'w-approval',
    models,
    authorize:async()=>({apiKey:'test'}),
    sources:[],
    grant:{id:'g',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:10},
    workspace:{
      root:ws,
      files:['README.md','documents/notes.md'],
      writablePaths:['documents/notes.md'],
      execution:'trusted-local',
      filePolicy:{readableRoots:['documents'],writableRoots:['documents'],allowedExtensions:['.md'],excludedPaths:[],maxFiles:64},
      checks:[{id:'noop',description:'noop',executable:process.execPath,args:['-e',''],timeoutMs:5000}],
    },
    mcpServers:[{id:'image_fetch',command:process.execPath,args:[fakeMcp],timeoutMs:5000}],
    imageFetch,
    approvalGate:gate,
  });

  const out=await main.run('req1','download');
  assert.equal(out.state,'answered');
  assert.equal(seen127Requests,1);
  assert.equal(existsSync(join(ws,'documents','images','denied.png')),false);
  assert.equal(existsSync(join(ws,'documents','images','ssrf.png')),false);
  assert.equal(existsSync(join(ws,'documents','images','ssrf2.png')),false);
});

test('serveMainWeb exposes pendingApprovals in state/SSE, authenticates POST /api/approvals, and ships web approval UI',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-web-approvals-'));
  const ws=join(dir,'ws');
  mkdirSync(join(ws,'documents'),{recursive:true});
  writeFileSync(join(ws,'documents','notes.md'),'notes\n');

  const accessCode=randomBytes(32).toString('base64url');
  const faux=fauxProvider({api:'web-approvals-test',tokensPerSecond:0});
  const models=createModels();models.setProvider(faux.provider);
  const service=new MainService({
    inboxFile:join(dir,'service.sqlite'),
    openWork:()=>openMain({
      directory:join(dir,'main'),
      workId:'work',
      models,
      authorize:async()=>({apiKey:'test'}),
      sources:[],
      grant:{id:'g',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:10},
      workspace:{
        root:ws,
        files:['documents/notes.md'],
        writablePaths:['documents/notes.md'],
        execution:'trusted-local',
        checks:[{id:'noop',description:'noop',executable:process.execPath,args:['-e',''],timeoutMs:5000}],
      },
    }),
  });
  const gate=new ApprovalGate();
  const web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode,port:0,approvalGate:gate});
  t.after(async()=>{gate.cancelWork('work');await web.close();await service.close();rmSync(dir,{recursive:true,force:true});});

  const login=await fetch(web.origin+'/api/login',{
    method:'POST',
    headers:{Origin:web.origin,'Content-Type':'application/json'},
    body:JSON.stringify({code:accessCode}),
  });
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const {csrf}=await login.json();

  const pendingPromise=gate.request({workId:'work',kind:'workspace-command',title:'執行測試',detail:'echo ok'});
  const stateRes=await fetch(web.origin+'/api/state',{headers:{Cookie:cookie,Origin:web.origin}});
  assert.equal(stateRes.status,200);
  const stateBody=await stateRes.json();
  assert.equal(stateBody.pendingApprovals.length,1);
  const approvalId=stateBody.pendingApprovals[0].id;

  const unauth=await fetch(web.origin+'/api/approvals',{
    method:'POST',
    headers:{Origin:web.origin,'Content-Type':'application/json'},
    body:JSON.stringify({id:approvalId,decision:'allow-once'}),
  });
  assert.equal(unauth.status,401);

  const bad=await fetch(web.origin+'/api/approvals',{
    method:'POST',
    headers:{Cookie:cookie,'X-Mira-CSRF':csrf,Origin:web.origin,'Content-Type':'application/json'},
    body:JSON.stringify({id:approvalId,decision:'always'}),
  });
  assert.equal(bad.status,400);

  const missing=await fetch(web.origin+'/api/approvals',{
    method:'POST',
    headers:{Cookie:cookie,'X-Mira-CSRF':csrf,Origin:web.origin,'Content-Type':'application/json'},
    body:JSON.stringify({id:'missing-id',decision:'deny'}),
  });
  assert.equal(missing.status,404);

  const ok=await fetch(web.origin+'/api/approvals',{
    method:'POST',
    headers:{Cookie:cookie,'X-Mira-CSRF':csrf,Origin:web.origin,'Content-Type':'application/json'},
    body:JSON.stringify({id:approvalId,decision:'allow-once'}),
  });
  assert.equal(ok.status,200);
  const okBody=await ok.json();
  assert.equal(okBody.ok,true);
  assert.deepEqual(okBody.pendingApprovals,[]);
  assert.equal(await pendingPromise,'approved');

  const html=readFileSync(resolve('web/index.html'),'utf8');
  const appJs=readFileSync(resolve('web/app.js'),'utf8');
  assert.match(html,/id="live-approvals"/);
  assert.match(appJs,/function renderApprovals\(/);
  assert.match(appJs,/events\.addEventListener\('approvals'/);
  assert.match(appJs,/api\('approvals'/);
});
