import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{appendFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {basename,join,parse,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentSystemPrompt} from '@earendil-works/pi-ai';
import {getCurrentTools} from '@earendil-works/pi-ai/utils/transcript';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {ApprovalGate} from '../src/runtime/host/approval-gate.ts';
import {AgyWorker} from '../src/runtime/delegation/agy-worker.ts';
import {classifyWrite} from '../src/runtime/host/permission-policy.ts';
import {PrivacyVault} from '../src/runtime/privacy/privacy-filter.ts';
import {machineToolsExtension,readPermissionAudit} from '../src/runtime/main/machine-tools.ts';
import {mainInstructions} from '../src/runtime/main/main-tool-protocol.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
import {runBrowserApp} from './browser-app-loader.mjs';

function temp(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'mira-machine-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo'),outside=join(dir,'outside'),state=join(dir,'state');
  for(const path of [repo,outside,state])mkdirSync(path);
  return {dir,repo,outside,state};
}

function fixture(t,options={}){
  const {dir,repo,outside,state}=temp(t),requests=[],commands=[];
  const workId=options.workId??'machine-test';
  const tools=machineToolsExtension({
    policy:{readRoots:[dir],gitRunner:path=>({inWorkTree:path.startsWith(repo+sep),repoRoot:repo}),...options.policy},
    stateDirectory:state,workId,defaultCwd:repo,mainIsLocal:false,getMode:()=>mode,guard:()=>{},
    approvalGate:{async request(req){requests.push(req);return 'approved';}},
    execute:async opts=>{commands.push(opts);return {ok:true,exitCode:0,timedOut:false,aborted:false,stdout:'v22.0.0',stderr:''};},
    ...Object.fromEntries(Object.entries(options).filter(([key])=>key!=='policy')),
  }).tools;
  let mode='default';
  const tool=name=>tools.find(item=>item.name===name);
  async function invoke(name,args,signal){
    const selected=tool(name);
    const validated=validateToolArguments(selected,{name,arguments:args});
    return (await selected.execute(validated,null,{abortSignal:signal})).output[0].text;
  }
  return {dir,repo,outside,state,requests,commands,workId,auditFile:join(state,'permission-audit.jsonl'),tool,invoke,
    setMode(value){mode=value;},run:async (...args)=>JSON.parse(await invoke(...args))};
}

function pending(gate,workId,decision){
  const [card]=gate.pendingFor(workId);
  assert.ok(card,'expected an approval card');
  assert.equal(gate.resolve(workId,card.id,decision),true);
  return card;
}

function verifyBackup(f,original,backupPath,expected){
  const parts=relative(join(f.state,'machine-backups'),backupPath).split(sep);
  assert.match(parts[0],/^\d{4}-\d{2}-\d{2}$/);
  assert.match(parts[1],/^\d+-/);
  assert.ok(parts[2]);
  assert.deepEqual(parts.slice(3),original.slice(parse(original).root.length).split(sep));
  assert.deepEqual(readFileSync(backupPath),Buffer.from(expected));
}

test('strict schemas and the guard protect every machine tool entry point',async t=>{
  let blocked=false,calls=0;
  const f=fixture(t,{guard:()=>{calls++;if(blocked)throw Error('stale-binding');}});
  const args={read_path:{path:f.dir},list_path:{path:f.dir},search_paths:{path:f.dir,query:'hello'},
    write_path:{path:join(f.repo,'file.txt'),content:'hi'},edit_path:{path:f.dir,edits:[{find:'x',replace:'y'}]},
    delete_path:{path:f.dir},run_command:{command:'node --version'}};
  for(const [name,input] of Object.entries(args)){
    const tool=f.tool(name);
    assert.equal(tool.executionMode,'sequential');
    assert.equal(tool.replay,['read_path','list_path','search_paths'].includes(name)?'safe':'unsafe');
    await assert.rejects(f.run(name,{...input,extra:true}),/Validation failed/);
  }
  for(const [name,input] of [
    ['read_path',{path:f.dir,startLine:0}],['list_path',{path:f.dir,maxEntries:501}],
    ['search_paths',{path:f.dir,query:'x\n'}],['search_paths',{path:f.dir,query:'x\0y'}],
    ['edit_path',{path:f.dir,edits:[{find:'x',replace:'y',extra:1}]}],
    ['run_command',{command:'node --version',timeoutMs:999}],
  ])await assert.rejects(f.run(name,input),/Validation failed/);
  assert.equal(calls,0);
  blocked=true;
  for(const [name,input] of Object.entries(args))await assert.rejects(f.run(name,input),/stale-binding/);
  assert.equal(calls,7);
  assert.equal(existsSync(f.auditFile),false);
});

test('plan, default and full-auto apply to all seven tools with audited tier and decision',async t=>{
  const f=fixture(t);
  for(const mode of ['plan','default','full-auto']){
    f.setMode(mode);
    const file=join(f.repo,mode+'.txt'),outside=join(f.outside,mode+'.txt'),created=join(f.outside,'create-'+mode+'.txt');
    writeFileSync(file,'needle\n');writeFileSync(outside,'outside');
    const count=f.requests.length;
    assert.equal((await f.run('read_path',{path:file})).text,'needle\n');
    assert.ok((await f.run('list_path',{path:f.repo})).entries.some(e=>e.path===file));
    assert.equal((await f.run('search_paths',{path:f.repo,query:'needle'})).matches[0].text,'needle');
    for(const [name,args] of [
      ['write_path',{path:created,content:'new'}],
      ['edit_path',{path:outside,edits:[{find:'outside',replace:'changed'}]}],
      ['delete_path',{path:outside}],
      ['run_command',{command:'node --version'}],
      ['run_command',{command:'echo harmless'}],
    ]){
      const result=await f.run(name,args);
      assert.equal(result.ok,mode!=='plan',JSON.stringify(result));
      if(mode==='plan')assert.equal(result.error,'permission-denied');
    }
    const audit=readPermissionAudit(f.auditFile,f.workId,8);
    assert.deepEqual(audit.map(e=>e.tier),['L0','L0','L0','L2','L2','L2','L1','L2']);
    const decision=mode==='plan'?'deny':mode==='default'?'ask':'allow';
    assert.deepEqual(audit.map(e=>e.decision),['allow','allow','allow',decision,decision,decision,mode==='plan'?'deny':'allow',decision]);
    assert.ok(audit.every(e=>e.mode===mode));
    assert.equal(f.requests.length-count,mode==='default'?4:0);
  }
  assert.equal(f.commands.length,4);
  assert.equal(f.commands[0].cwd,f.repo);
});

test('local Main caps full-auto for all L2 operations',async t=>{
  const f=fixture(t,{mainIsLocal:true});f.setMode('full-auto');
  const path=join(f.outside,'file.txt');
  await f.run('write_path',{path,content:'original'});
  await f.run('edit_path',{path,edits:[{find:'original',replace:'replacement'}]});
  await f.run('delete_path',{path});
  await f.run('run_command',{command:'echo harmless'});
  assert.deepEqual(f.requests.map(req=>req.kind),['machine-write','machine-write','machine-delete','machine-command']);
  assert.ok(readPermissionAudit(f.auditFile,f.workId).every(e=>e.tier==='L2'&&e.mode==='full-auto'&&e.decision==='ask'));
});

test('credential, protected, and unreadable paths stay blocked even in full-auto',async t=>{
  const f=fixture(t,{policy:{extraDeniedPaths:[]}});
  // Use a second extension with an explicit denied subtree under an otherwise readable root.
  const hidden=join(f.repo,'hidden'),git=join(f.repo,'.git');
  mkdirSync(hidden);mkdirSync(git);
  const creds=[join(f.repo,'.env'),join(f.repo,'server.key'),join(hidden,'blocked.txt')];
  for(const path of [...creds,join(git,'index'),join(f.repo,'visible.txt')])writeFileSync(path,'needle');
  const extension=machineToolsExtension({policy:{readRoots:[f.dir],extraDeniedPaths:[hidden]},stateDirectory:f.state,
    workId:f.workId,defaultCwd:f.repo,mainIsLocal:false,getMode:()=> 'full-auto',guard(){},
    execute:()=>assert.fail('denied command was run')});
  const run=async (name,args)=>JSON.parse((await extension.tools.find(tool=>tool.name===name).execute(args,null,{})).output[0].text);
  for(const path of creds){
    for(const [name,args] of [
      ['read_path',{path}],['search_paths',{path,query:'needle'}],['write_path',{path,content:'new'}],
      ['edit_path',{path,edits:[{find:'needle',replace:'new'}]}],['delete_path',{path}],
      ['run_command',{command:'cat "'+path+'"'}],
    ])assert.equal((await run(name,args)).error,'permission-denied',name+' '+path);
    assert.equal(readFileSync(path,'utf8'),'needle');
  }
  assert.equal((await run('list_path',{path:hidden})).error,'permission-denied');
  const entries=(await run('list_path',{path:f.repo,recursive:true})).entries;
  for(const path of [...creds,hidden,f.state])assert.ok(!entries.some(e=>e.path===path));
  const search=await run('search_paths',{path:f.repo,query:'needle'});
  assert.deepEqual(search.matches.map(e=>basename(e.path)),['visible.txt']);
  const alias=join(f.repo,'alias');
  symlinkSync(hidden,alias,process.platform==='win32'?'junction':'dir');
  assert.equal((await run('read_path',{path:join(alias,'blocked.txt')})).error,'permission-denied');
  assert.ok(!(await run('list_path',{path:f.repo,recursive:true})).entries.some(e=>e.path===alias));
  for(const path of [join(git,'index'),join(f.state,'new.txt'),f.auditFile,join(f.repo,'permission-audit-archive.jsonl')]){
    assert.equal((await run('write_path',{path,content:'unsafe'})).error,'permission-denied');
    assert.equal((await run('delete_path',{path})).error,'permission-denied');
  }
  assert.equal(classifyWrite(join(f.repo,'permission-audit-other.jsonl'),'modify').tier,'L3');
  assert.equal(classifyWrite('C:\\Windows\\System32\\mira-phase2-test.txt','modify',{platform:'win32'}).tier,'L3');
  assert.equal((await run('read_path',{path:f.auditFile})).error,'permission-denied');
  assert.equal((await run('delete_path',{path:f.repo})).error,'delete-protected-entry');
  assert.equal(existsSync(git),true);
  for(const [cwd,error,tier] of [[hidden,'permission-denied','L3'],[tmpdir(),'permission-denied','L3'],
    [join(f.repo,'visible.txt'),'invalid-cwd','L0'],[join(f.repo,'missing'),'invalid-cwd','L0']]){
    assert.equal((await run('run_command',{command:'node --version',cwd})).error,error);
    const [row]=readPermissionAudit(f.auditFile,f.workId,1);
    assert.equal(row.tier,tier);assert.equal(row.cwd,cwd);
  }
});

test('pages, traversal, regex and the serialized search output are bounded',async t=>{
  const f=fixture(t),path=join(f.repo,'long.txt');
  writeFileSync(path,'台'.repeat(11000)+'\nsecond\nthird');
  const first=await f.run('read_path',{path});
  assert.equal(first.startLine,1);assert.equal(first.endLine,1);assert.equal(first.totalLines,3);
  assert.equal(first.lineTruncated,true);assert.equal(first.nextStartLine,2);
  assert.equal(Buffer.byteLength(first.text),32766);assert.doesNotMatch(first.text,/\uFFFD/);
  assert.deepEqual(await f.run('read_path',{path,startLine:2,maxLines:1}),{
    ok:true,path,totalLines:3,startLine:2,endLine:2,text:'second',nextStartLine:3});
  assert.deepEqual(await f.run('read_path',{path,startLine:10}),{ok:true,path,totalLines:3,startLine:10,text:''});
  mkdirSync(join(f.repo,'sub'));
  const sub=join(f.repo,'sub','file.txt');
  writeFileSync(sub,('Needle '+ '台'.repeat(400)+'\n').repeat(240));
  assert.equal((await f.run('list_path',{path:f.repo,maxEntries:1})).truncated,true);
  assert.ok(!(await f.run('list_path',{path:f.repo})).entries.some(e=>e.path===sub));
  assert.ok((await f.run('list_path',{path:f.repo,recursive:true})).entries.some(e=>e.path===sub));
  assert.deepEqual((await f.run('search_paths',{path:sub,query:'needle',caseSensitive:true})).matches,[]);
  assert.equal((await f.run('search_paths',{path:sub,query:'[' ,regex:true})).error,'invalid-regex');
  const zero=await f.run('search_paths',{path:sub,query:'^',regex:true,maxMatches:2});
  assert.deepEqual(zero.matches.map(m=>m.line),[1,2]);assert.equal(zero.truncated,true);
  const json=await f.invoke('search_paths',{path:f.repo,query:'needle',maxMatches:200});
  const result=JSON.parse(json);
  assert.ok(Buffer.byteLength(json)<=48*1024);
  assert.equal(result.truncated,true);
  assert.ok(result.matches.length>1&&result.matches.every(e=>e.text.length<=300&&e.path===sub));
});

test('recursive listing and search skip inaccessible or vanished children but report root errors',async t=>{
  const f=fixture(t);
  const directoryErrors=new Map(['EACCES','EPERM','ENOENT'].map(code=>[join(f.repo,code),code]));
  for(const path of directoryErrors.keys()){
    mkdirSync(path);writeFileSync(join(path,'hidden.txt'),'needle');
  }
  const readable=join(f.repo,'readable'),sibling=join(readable,'sibling.txt');
  mkdirSync(readable);writeFileSync(sibling,'needle');
  const inaccessible=join(f.repo,'inaccessible.txt'),busy=join(f.repo,'busy.txt');
  for(const path of [inaccessible,busy])writeFileSync(path,'needle');

  const {opendirSync,lstatSync,readFileSync}=fs;
  const fail=code=>{throw Object.assign(Error(code),{code});};
  t.mock.method(fs,'opendirSync',(path,...args)=>{
    const code=directoryErrors.get(path);
    if(code)fail(code);
    return opendirSync(path,...args);
  });
  t.mock.method(fs,'lstatSync',(path,...args)=>{
    if(path===inaccessible)fail('EACCES');
    return lstatSync(path,...args);
  });
  t.mock.method(fs,'readFileSync',(path,...args)=>{
    if(path===busy)fail('EBUSY');
    return readFileSync(path,...args);
  });
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  syncBuiltinESMExports();

  const list=await f.run('list_path',{path:f.repo,recursive:true});
  assert.equal(list.ok,true,JSON.stringify(list));
  assert.ok(list.entries.some(e=>e.path===sibling));
  assert.ok(list.entries.every(e=>basename(e.path)!=='hidden.txt'));
  const search=await f.run('search_paths',{path:f.repo,query:'needle'});
  assert.equal(search.ok,true,JSON.stringify(search));
  assert.deepEqual(search.matches,[{path:sibling,line:1,text:'needle'}]);
  const direct=await f.run('list_path',{path:join(f.repo,'EPERM'),recursive:true});
  assert.equal(direct.ok,false);
  assert.equal(direct.error,'EPERM');
  assert.equal((await f.run('search_paths',{path:busy,query:'needle'})).error,'EBUSY');
});

test('write_path creates nested parents only after permission is granted',async t=>{
  const gate=new ApprovalGate(),f=fixture(t,{approvalGate:gate});
  const parent=join(f.outside,'new-sub'),path=join(parent,'nested','file.txt');
  const args={path,content:'new text'};
  f.setMode('plan');
  assert.equal((await f.run('write_path',args)).error,'permission-denied');
  assert.equal(existsSync(parent),false);

  f.setMode('default');
  const denied=f.run('write_path',args);
  pending(gate,f.workId,'deny');
  assert.equal((await denied).error,'denied');
  assert.equal(existsSync(parent),false);

  const approved=f.run('write_path',args);
  assert.equal(existsSync(parent),false);
  pending(gate,f.workId,'allow-once');
  assert.deepEqual(await approved,{ok:true,path,op:'create'});
  assert.equal(readFileSync(path,'utf8'),args.content);
});

test('text operations reject binary files, oversized files, and symlinks',async t=>{
  const f=fixture(t),target=join(f.repo,'readable.txt');
  writeFileSync(target,'needle');
  const files=[[Buffer.from([0x61,0x00]),'binary-file'],[Buffer.from([0xc3,0x28]),'binary-file'],
    [Buffer.alloc(1024*1024+1,0x61),'file-too-large']];
  for(const [index,[original,error]] of files.entries()){
    const path=join(f.repo,'file-'+index+'.txt');
    writeFileSync(path,original);
    for(const [name,args] of [['read_path',{path}],['write_path',{path,content:'replacement'}],
      ['edit_path',{path,edits:[{find:'a',replace:'x'}]}]])assert.equal((await f.run(name,args)).error,error);
    assert.deepEqual(readFileSync(path),original);
  }
  const symbolic=join(f.repo,'link.txt');
  try{symlinkSync(target,symbolic,'file');}
  catch(error){if(process.platform!=='win32'||error.code!=='EPERM')throw error;t.diagnostic('Windows account cannot create file symlinks');}
  if(existsSync(symbolic)){
    assert.equal((await f.run('read_path',{path:symbolic})).error,'not-regular-file');
    assert.equal((await f.run('write_path',{path:symbolic,content:'replacement'})).error,'not-regular-file');
    assert.ok(!(await f.run('list_path',{path:f.repo})).entries.some(e=>e.path===symbolic));
  }
  assert.deepEqual((await f.run('search_paths',{path:f.repo,query:'a'})).matches,[]);
  const folder=join(f.repo,'folder');mkdirSync(folder);
  assert.equal((await f.run('write_path',{path:folder,content:'x'})).error,'not-regular-file');
  assert.equal((await f.run('write_path',{path:join(f.repo,'new'),content:'NUL\0'})).error,'binary-content');
});

test('hard-linked files can be read, searched, and replaced with a snapshot',async t=>{
  const f=fixture(t),original=join(f.repo,'original.txt'),path=join(f.repo,'hard.txt');
  writeFileSync(original,'needle');linkSync(original,path);
  assert.equal((await f.run('read_path',{path})).text,'needle');
  assert.deepEqual((await f.run('search_paths',{path,query:'needle'})).matches,[{path,line:1,text:'needle'}]);
  const result=await f.run('write_path',{path,content:'replacement'});
  assert.equal(result.ok,true,JSON.stringify(result));
  verifyBackup(f,path,result.backupPath,'needle');
  assert.equal(readFileSync(path,'utf8'),'replacement');
  assert.equal(readFileSync(original,'utf8'),'needle');
});

test('write and exact edit keep restorable snapshots, while invalid edits fail before approval',async t=>{
  const f=fixture(t),path=join(f.outside,'notes.txt');
  const original='\uFEFF甲\r\n唯一一行\r\n',next='second\r\nversion\r\n';
  writeFileSync(path,original);
  const modified=await f.run('write_path',{path,content:next});
  assert.equal(modified.op,'modify');verifyBackup(f,path,modified.backupPath,original);
  assert.equal(readFileSync(path,'utf8'),next);
  assert.equal(f.requests[0].kind,'machine-write');
  assert.equal(f.requests[0].scopeKey,'machine-write:'+path);
  assert.match(f.requests[0].title,/允許.*寫入/);assert.match(f.requests[0].detail,/Git.*\n.*\nmodify$/);
  assert.ok(f.requests[0].detail.includes(path));
  const edited=await f.run('edit_path',{path,edits:[{find:'second',replace:'third'},{find:'version',replace:'draft'}]});
  assert.equal(edited.edits,2);
  assert.equal(readFileSync(path,'utf8'),'third\r\ndraft\r\n');
  verifyBackup(f,path,edited.backupPath,next);
  assert.notEqual(modified.backupPath,edited.backupPath);
  assert.equal(f.requests[1].scopeKey,f.requests[0].scopeKey);
  assert.ok(f.requests[1].detail.includes('2 處'));
  writeFileSync(path,readFileSync(modified.backupPath));assert.equal(readFileSync(path,'utf8'),original);
  for(const [edits,error] of [
    [[{find:'不存在',replace:'x'}],'edit-find-not-found'],
    [[{find:'\r\n',replace:'x'}],'edit-find-not-unique'],
    [[{find:'唯一',replace:'x'},{find:'一一行',replace:'y'}],'edits-overlap'],
  ])assert.equal((await f.run('edit_path',{path,edits})).error,error);
  assert.equal(f.requests.length,2);
});

test('each security-core change requires an unscoped high-risk approval, including in full-auto',async t=>{
  const gate=new ApprovalGate();
  const f=fixture(t,{approvalGate:{request(req){f.requests.push(req);return gate.request(req);}}});
  const path=join(f.repo,'src','runtime','host','approval-gate.ts');
  const create=f.run('write_path',{path,content:'original'});
  assert.equal(existsSync(path),false);
  const createCard=pending(gate,f.workId,'allow-once');
  assert.equal((await create).ok,true);

  f.setMode('full-auto');
  const edit=f.run('edit_path',{path,edits:[{find:'original',replace:'replacement'}]});
  const editCard=pending(gate,f.workId,'deny');
  assert.equal((await edit).error,'denied');
  assert.equal(readFileSync(path,'utf8'),'original');

  const drop=f.run('delete_path',{path});
  const deleteCard=pending(gate,f.workId,'allow-once');
  assert.equal((await drop).ok,true);
  assert.equal(existsSync(path),false);
  for(const approval of [...f.requests,createCard,editCard,deleteCard]){
    assert.equal(Object.hasOwn(approval,'scopeKey'),false);
    assert.equal(approval.risk,'high');
    assert.equal(approval.recommendation,'deny');
    assert.ok(approval.explanation.includes(path));
  }
  assert.equal(f.requests.length,3);
});

test('approvals include exact targets and surface denial, timeout, abort and unavailable',async t=>{
  const gate=new ApprovalGate({defaultTimeoutMs:100}),f=fixture(t,{approvalGate:gate});
  const path=join(f.outside,'sample.txt'),created=join(f.outside,'new.txt');writeFileSync(path,'exact bytes');
  const create=f.run('write_path',{path:created,content:'created'});
  assert.equal(existsSync(f.auditFile),false);
  const createCard=pending(gate,f.workId,'allow-once');
  assert.equal(createCard.scopeKey,'machine-write:'+created);
  assert.ok(createCard.detail.endsWith(created+'\ncreate'));
  assert.deepEqual([createCard.risk,createCard.recommendation,createCard.judgeSource],['medium','allow','規則說明']);
  assert.ok(createCard.explanation.includes(created));
  assert.equal((await create).op,'create');
  const edit=f.run('edit_path',{path,edits:[{find:'exact',replace:'different'}]});
  assert.match(pending(gate,f.workId,'deny').explanation,/1 處內容.*備份原檔/);
  assert.equal((await edit).error,'denied');
  assert.equal(readFileSync(path,'utf8'),'exact bytes');
  const drop=f.run('delete_path',{path});
  const deleteCard=pending(gate,f.workId,'allow-once');
  assert.equal(deleteCard.kind,'machine-delete');assert.equal(deleteCard.scopeKey,undefined);
  assert.match(deleteCard.title,/備份/);assert.ok(deleteCard.detail.includes(path));
  assert.deepEqual([deleteCard.risk,deleteCard.recommendation,deleteCard.judgeSource],['medium','allow','規則說明']);
  assert.match(deleteCard.explanation,/移到 Mira 的備份區/);
  const deleted=await drop;
  verifyBackup(f,path,deleted.backupPath,'exact bytes');assert.equal(existsSync(path),false);
  const command='echo harmless',run=f.run('run_command',{command,cwd:f.outside,timeoutMs:1234});
  await Promise.resolve();
  const cmdCard=pending(gate,f.workId,'allow-once');
  assert.equal(cmdCard.kind,'machine-command');assert.equal(cmdCard.scopeKey,undefined);
  assert.match(cmdCard.detail,/^[^\n]*\p{Script=Han}/u);
  assert.ok(cmdCard.detail.includes(command+'\n工作目錄：'+f.outside));
  assert.deepEqual([cmdCard.risk,cmdCard.recommendation,cmdCard.judgeSource],['high','deny','規則說明（雲端判斷官不可用）']);
  assert.match(cmdCard.explanation,/預設建議拒絕/);
  assert.equal((await run).ok,true);
  assert.deepEqual(f.commands[0],{command,cwd:f.outside,timeoutMs:1234,signal:undefined});
  assert.equal((await f.run('run_command',{command})).error,'timeout');
  const controller=new AbortController(),aborted=f.run('run_command',{command},controller.signal);
  controller.abort();
  assert.equal((await aborted).error,'aborted');
  const unavailable=fixture(t,{approvalGate:undefined});
  assert.equal((await unavailable.run('run_command',{command})).error,'approval-unavailable');
  assert.deepEqual(readPermissionAudit(f.auditFile,f.workId).map(e=>e.outcome),['success','denied','success','success','timeout','aborted']);
  assert.equal(readPermissionAudit(unavailable.auditFile,unavailable.workId)[0].outcome,'approval-unavailable');
});

test('run_command calls the cloud only when the classification requests it and still needs the owner to approve',async t=>{
  const calls=[];
  const judgeCommand=async(prompt,key)=>{
    calls.push({prompt,key});
    return {state:'answered',text:'{"risk":"high","recommendation":"deny","explanation":"這個指令影響無法確定。"}',vendor:'google',model:'gemini-test'};
  };
  const f=fixture(t,{judgeCommand,approvalGate:{async request(req){f.requests.push(req);return 'denied';}}});
  assert.equal((await f.run('run_command',{command:'npm install'})).error,'denied');
  assert.equal(f.requests[0].judgeSource,'規則說明');
  assert.deepEqual(calls,[]);
  assert.equal((await f.run('run_command',{command:'echo harmless'})).error,'denied');
  assert.equal(calls.length,1);
  assert.match(calls[0].key,/^cmd-judge:machine-test:[a-f0-9-]+$/);
  assert.match(calls[0].prompt,/echo harmless/);
  const cloud=f.requests[1];
  assert.deepEqual([cloud.risk,cloud.recommendation,cloud.explanation,cloud.judgeSource],
    ['high','deny','這個指令影響無法確定。','雲端判斷官（google / gemini-test）']);
  assert.equal(f.commands.length,0);
});

test('a low/medium cloud allow settles a recoverable command without an owner card',async t=>{
  const judgeCommand=async()=>({state:'answered',text:'{"risk":"low","recommendation":"allow","explanation":"指令影響有限。"}',vendor:'google',model:'gemini-test'});
  const f=fixture(t,{judgeCommand,approvalGate:{async request(req){f.requests.push(req);return 'denied';}}});
  assert.equal((await f.run('run_command',{command:'echo harmless'})).ok,true);
  assert.deepEqual(f.requests,[],'no owner card opened');
});

test('a cloud verdict never auto-settles destructive categories',async t=>{
  const judgeCommand=async()=>({state:'answered',text:'{"risk":"low","recommendation":"allow","explanation":"規則看不出風險。"}',vendor:'google',model:'gemini-test'});
  const f=fixture(t,{judgeCommand,approvalGate:{async request(req){f.requests.push(req);return 'approved';}}});
  assert.equal((await f.run('run_command',{command:'rm report.txt'})).ok,true);
  assert.equal(f.requests.length,1,'delete still reaches the owner card');
  assert.match(f.requests[0].judgeSource,/^雲端判斷官/);
});

test('aborting during judgement records an abort and never opens a card or runs the command',async t=>{
  const controller=new AbortController();
  let cloudSignal;
  const f=fixture(t,{judgeCommand:(_prompt,_key,signal)=>{
    cloudSignal=signal;
    return new Promise(()=>{});
  }});
  const result=f.run('run_command',{command:'echo harmless'},controller.signal);
  assert.ok(cloudSignal);
  controller.abort(new Error('owner stopped'));
  assert.equal((await result).error,'aborted');
  assert.equal(cloudSignal.aborted,true);
  assert.deepEqual(f.requests,[]);
  assert.deepEqual(f.commands,[]);
  assert.equal(readPermissionAudit(f.auditFile,f.workId)[0].outcome,'aborted');
});

test('switching to plan while awaiting approval stops writes, moves, and commands',async t=>{
  const gate=new ApprovalGate(),f=fixture(t,{approvalGate:gate});
  const path=join(f.outside,'notes.txt');writeFileSync(path,'version one');
  for(const [tool,args] of [['edit_path',{path,edits:[{find:'one',replace:'two'}]}],
    ['delete_path',{path}],['run_command',{command:'echo harmless'}]]){
    f.setMode('default');
    const operation=f.run(tool,args);
    await Promise.resolve();
    f.setMode('plan');pending(gate,f.workId,'allow-once');
    assert.equal((await operation).error,'permission-denied');
  }
  assert.equal(readFileSync(path,'utf8'),'version one');
  assert.equal(f.commands.length,0);
});

test('cross-drive directory move removes the original only after a successful copy',async t=>{
  const f=fixture(t),dir=join(f.outside,'folder'),subdir=join(dir,'sub'),file=join(subdir,'bytes.bin');
  mkdirSync(subdir,{recursive:true});
  const bytes=Buffer.from([0x00,0xff,0x01]);writeFileSync(file,bytes);
  const rename=fs.renameSync,copy=fs.cpSync;
  const restore=()=>{
    fs.renameSync=rename;fs.cpSync=copy;syncBuiltinESMExports();
  };
  try{
    fs.renameSync=(from,to)=>{
      if(from===dir)throw Object.assign(Error('cross-device'),{code:'EXDEV'});
      return rename(from,to);
    };
    fs.cpSync=(_from,to)=>{
      mkdirSync(to);
      throw Object.assign(Error('copy failed'),{code:'EIO'});
    };
    syncBuiltinESMExports();
    assert.equal((await f.run('delete_path',{path:dir})).error,'EIO');
    assert.deepEqual(readFileSync(file),bytes);
    fs.cpSync=copy;syncBuiltinESMExports();
    const result=await f.run('delete_path',{path:dir});
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(existsSync(dir),false);
    verifyBackup(f,file,join(result.backupPath,'sub','bytes.bin'),bytes);
  }finally{restore();}
});

test('privacy filters nested output values and failures before JSON serialization',async t=>{
  const vault=new PrivacyVault({load:()=>[],save:()=>{}}),privateTerm='暗號甲',email='person@example.org';
  let privacy=true;
  const f=fixture(t,{maskText:text=>privacy?vault.mask(text,{terms:[privateTerm]}).text:text,
    execute:async()=>({ok:true,exitCode:0,timedOut:false,aborted:false,stdout:privateTerm,stderr:email})});
  const path=join(f.repo,privateTerm+'.txt');writeFileSync(path,privateTerm+' '+email);
  for(const [tool,args] of [['read_path',{path}],['search_paths',{path:f.repo,query:email}],['list_path',{path:f.repo}],
    ['edit_path',{path,edits:[{find:'not found',replace:'x'}]}],['run_command',{command:'node --version'}]]){
    const masked=await f.invoke(tool,args);assert.doesNotMatch(masked,/暗號甲|person@example\.org/);
    assert.match(masked,/\[PRIVATE_1\]/);
    if(['read_path','search_paths','run_command'].includes(tool))assert.match(masked,/\[PRIVATE_2\]/);
    JSON.parse(masked);
    privacy=false;
    const raw=await f.invoke(tool,args);assert.match(raw,/暗號甲/);
    if(['read_path','search_paths','run_command'].includes(tool))assert.match(raw,/person@example\.org/);
    privacy=true;
  }
});

test('openMain offers machine and existing workspace tools, executes git-tracked edits, and enforces approval',async t=>{
  let main,legacy;
  t.after(async()=>{await main?.close();await legacy?.close();});
  const {dir,repo,outside,state}=temp(t);
  const tracked=join(repo,'tracked.txt'),external=join(outside,'external.txt');
  const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
  const finish=message=>fauxAssistantMessage(message);
  const contextIndex=prompt=>JSON.parse(prompt.match(/<context_index>\s*([\s\S]*?)\s*<\/context_index>/)[1]);
  const lastResult=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
  const git=(...args)=>execFileSync('git',['-C',repo,...args],{stdio:'ignore'});
  git('init','-q');writeFileSync(tracked,'tracked original');git('add','--','tracked.txt');
  const approvals=[];
  const approving=new ApprovalGate({defaultTimeoutMs:4000,onUpdate(workId,cards){
    if(!cards.length)return;
    const card=cards[0];approvals.push(card);
    approving.resolve(workId,card.id,approvals.length===1?'allow-once':'deny');
  }});
  let permissionMode,privacy=true;
  const models=createModels(),faux=fauxProvider({api:'machine-test',tokensPerSecond:0});models.setProvider(faux.provider);
  const workspace={root:repo,files:['tracked.txt'],writablePaths:['tracked.txt'],execution:'trusted-local',
    checks:[{id:'node-version',description:'Node version',executable:process.execPath,args:['--version'],timeoutMs:1000}]};
  const options={directory:state,workId:'work',sources:[],models,authorize:async()=>({apiKey:'offline'}),workspace,
    grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:12}};
  faux.setResponses([
    c=>{
      const names=getCurrentTools(c.messages).map(tool=>tool.name),prompt=getCurrentSystemPrompt(c.messages);
      for(const name of ['read_files','write_files','read_path','list_path','search_paths','write_path','edit_path','delete_path','run_command'])
        assert.ok(names.includes(name),name);
      assert.ok(!names.includes('run_workspace_command'));
      assert.doesNotMatch(prompt,/There is no shell/);
      assert.match(prompt,/Machine access:/);
      const {mode,readRoots,miraSourceRoot}=contextIndex(prompt).machineAccess;
      assert.equal(mode,'default');
      assert.deepEqual(readRoots,[dir]);
      assert.equal(miraSourceRoot,undefined);
      return call('edit_path',{path:tracked,edits:[{find:'original',replace:'updated'}]});
    },
    c=>{
      const result=lastResult(c);assert.equal(result.ok,true,JSON.stringify(result));
      assert.equal(readFileSync(result.backupPath,'utf8'),'tracked original');
      return call('write_path',{path:external,content:'秘密代號 person@example.org'});
    },
    c=>{assert.equal(lastResult(c).ok,true);return call('edit_path',{path:external,edits:[{find:'秘密代號',replace:'overwritten'}]});},
    c=>{assert.equal(lastResult(c).error,'denied');return call('run_command',{command:'node --version'});},
    c=>{const r=lastResult(c);assert.equal(r.ok,true,JSON.stringify(r));assert.match(r.stdout.trim(),/^v\d+\.\d+\.\d+/);
      return call('read_path',{path:external});},
    c=>{assert.match(lastResult(c).text,/^\[PRIVATE_\d+\] \[PRIVATE_\d+\]$/);return finish('finished');},
    c=>{
      assert.equal(contextIndex(getCurrentSystemPrompt(c.messages)).machineAccess.mode,'plan');
      return call('write_path',{path:join(outside,'plan.txt'),content:'blocked'});
    },
    c=>{assert.equal(lastResult(c).error,'permission-denied');return finish('plan enforced');},
  ]);
  main=await openMain({...options,permissions:{readRoots:[dir]},
    approvalGate:approving,privacyRules:{terms:['秘密代號']},
    conversationModes:()=>({privacy,discussion:false,permissionMode})});
  const first=await main.run('one','Make the requested changes');
  assert.equal(first.message,'finished',JSON.stringify({first,steps:main.status().permissionAudit,approvals:approvals.length}));
  assert.equal(readFileSync(tracked,'utf8'),'tracked updated');
  assert.equal(readFileSync(external,'utf8'),'秘密代號 person@example.org');
  assert.equal(approvals.length,2);
  permissionMode='plan';privacy=false;
  assert.equal((await main.run('two','Plan the changes')).message,'plan enforced');
  const audit=main.status().permissionAudit;
  assert.deepEqual(audit.map(e=>[e.tool,e.tier,e.decision,e.outcome]),[
    ['edit_path','L1','allow','success'],['write_path','L2','ask','success'],['edit_path','L2','ask','denied'],
    ['run_command','L1','allow','success'],['read_path','L0','allow','success'],['write_path','L2','deny','denied'],
  ]);
  await main.close();main=undefined;
  faux.setResponses([c=>{
    const names=getCurrentTools(c.messages).map(tool=>tool.name);
    assert.ok(names.includes('run_workspace_command'));assert.ok(!names.includes('run_command'));
    const prompt=getCurrentSystemPrompt(c.messages);
    assert.match(prompt,/There is no shell or web search/);
    assert.equal(Object.hasOwn(contextIndex(prompt),'machineAccess'),false);
    return finish('legacy');
  }]);
  legacy=await openMain({...options,directory:join(dir,'legacy'),approvalGate:new ApprovalGate()});
  assert.equal((await legacy.run('legacy','Check tools')).message,'legacy');
  assert.deepEqual(legacy.status().permissionAudit,[]);
  assert.match(mainInstructions(['run_command'],{childWebSearch:true}),/Main has no direct web search/);
  assert.doesNotMatch(mainInstructions(['run_command']),/receipt|provenance|admitted|grant|fingerprint|hash|There is no shell/i);
});

test('openMain exposes miraSourceRoot when permissions.readRoots covers the Mira repo',async t=>{
  let main;
  t.after(async()=>{await main?.close();});
  const {state}=temp(t);
  const expectedRoot=resolve(fileURLToPath(new URL('..',import.meta.url)));
  const models=createModels(),faux=fauxProvider({api:'machine-source-root',tokensPerSecond:0});models.setProvider(faux.provider);
  faux.setResponses([c=>{
    const prompt=getCurrentSystemPrompt(c.messages);
    const contextIndex=JSON.parse(prompt.match(/<context_index>\s*([\s\S]*?)\s*<\/context_index>/)[1]);
    assert.equal(contextIndex.machineAccess.miraSourceRoot,expectedRoot);
    assert.match(contextIndex.machineAccess.note,/miraSourceRoot/);
    assert.match(prompt,/Self-maintenance:/);
    return fauxAssistantMessage('ok');
  }]);
  main=await openMain({
    directory:state,workId:'work-source-root',sources:[],models,authorize:async()=>({apiKey:'offline'}),
    grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:4},
    permissions:{readRoots:[expectedRoot]},
  });
  assert.equal((await main.run('one','Check source root')).message,'ok');
});

test('openMain command judge orders cloud vendors, stops on an unknown outcome, and masks local Main prompts',async t=>{
  const claude='claude-sonnet-5-5-high',openai='openai-codex/gpt-6.1-sol:high',google='gemini-4-neon-high';
  const mockKey='sk-proj-not-a-real-key-12345';
  const command='git fetch origin\necho PRIVATE-JUDGE-TERM\necho '+mockKey,explanation='會連線取得外部資料並在命令列顯示文字。';
  const reply=JSON.stringify({risk:'low',recommendation:'allow',explanation});
  for(const {provider,unknown=false,expected} of [
    {provider:'openai-codex',expected:[claude,google,openai]},
    {provider:'openai-codex',unknown:true,expected:[claude]},
    {provider:'local-openai',expected:[claude]},
  ])await t.test(provider+(unknown?' with unknown outcome':''),async t=>{
    const {dir,repo,state}=temp(t),attempted=[],cards=[],prompts=[];
    writeFileSync(join(repo,'notes.txt'),'fixture');
    const dispatch=AgyWorker.prototype.dispatch;
    t.mock.method(AgyWorker.prototype,'dispatch',function(attempt,signal){
      assert.equal(attempt.role,'discussant');
      attempted.push(attempt.model);
      if(unknown)return Promise.resolve({state:'unconfirmed',reason:'termination-unknown'});
      if(provider==='local-openai')return dispatch.call(this,attempt,signal);
      if(attempt.model===openai)return Promise.resolve({state:'completed',response:reply});
      return Promise.resolve({state:'failed',reason:'fixture-unavailable'});
    });
    const faux=fauxProvider({provider,api:'judge-main-test',tokensPerSecond:0}),models=createModels();
    models.setProvider(faux.provider);
    let privacy=false;
    const expiresAt=Date.now()+60000;
    const approvalGate=new ApprovalGate({onUpdate(workId,items){
      if(items.length){cards.push(items[0]);approvalGate.resolve(workId,items[0].id,'deny');}
    }});
    const main=await openMain({directory:state,workId:'judge-work',models,authorize:async()=>({apiKey:'test'}),
      grant:{id:'main',provider,model:'faux-1',expiresAt,maxCalls:8},sources:[],
      workspace:{root:repo,files:['notes.txt'],writablePaths:['notes.txt'],execution:'trusted-local',
        checks:[{id:'noop',description:'no operation',executable:process.execPath,args:['--version'],timeoutMs:5000}]},
      permissions:{readRoots:[dir]},approvalGate,privacyRules:{terms:['PRIVATE-JUDGE-TERM',repo]},
      conversationModes:()=>({privacy,discussion:false}),approveAgent:()=>true,
      agentRoutes:[
        ['pi-discuss','pi',openai],['agy-discuss','agy',google],['agy-claude-discuss','agy',claude],
      ].map(([route,kind,model])=>({route,kind,executable:process.execPath,stateDir:join(dir,route),
        grant:{id:route,expiresAt,maxCalls:3,timeoutMs:5000,cwd:repo,models:{[model]:kind}}})),
      executeAgy:async input=>{
        const payload=JSON.parse(input.stdin).message.content;
        prompts.push(JSON.parse(payload.match(/^Request \(JSON array\):\n(.+)$/m)[1])[0].content);
        return {stopped:false,exitCode:0,stderr:'',stdout:[
          {event:'init',init:{model:claude,permission_mode:'request-review',cwd:input.cwd}},
          {event:'step_update',step_update:{step_type:'agent_response'}},
          {event:'result',result:{status:'SUCCESS',model:claude,num_turns:1,response:JSON.stringify({text:reply}),
            usage:{input_tokens:20,output_tokens:10,thinking_tokens:0,cache_read_tokens:0,cache_write_tokens:0,total_tokens:30}}},
        ].map(JSON.stringify).join('\n')+'\n'};
      },
    });
    privacy=provider==='local-openai';
    try{
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall('run_command',{command,cwd:repo}),{stopReason:'toolUse'}),
        c=>{
          const result=JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
          assert.equal(result.error,unknown?'denied':undefined);
          return fauxAssistantMessage(unknown?'owner denied':'cloud allow');
        },
      ]);
      assert.equal((await main.run('command','Inspect a command approval')).message,unknown?'owner denied':'cloud allow');
      assert.deepEqual(attempted,expected);
      assert.equal(cards.length,unknown?1:0,'a cloud allow auto-settles and opens no card');
      if(unknown){
        assert.equal(cards[0].judgeSource,'規則說明（雲端判斷官不可用）');
        assert.equal(cards[0].recommendation,'deny');
      }
      assert.equal(main.status().permissionAudit.at(-1).outcome,unknown?'denied':'success');
      if(provider==='local-openai'){
        assert.equal(prompts.length,1);
        const [prompt]=prompts;
        assert.match(prompt,/指令（資料）：\ngit fetch origin\necho \[PRIVATE_\d+\]/);
        assert.match(prompt,/執行目錄（資料）：\n\[PRIVATE_\d+\]/);
        assert.match(prompt,/\[withheld: looks like a password or key\]/);
        assert.ok(!prompt.includes('PRIVATE-JUDGE-TERM')&&!prompt.includes(repo));
        assert.ok(!prompt.includes(mockKey));
      }
    }finally{
      await main.close();
    }
  });
});

class Element {
  children=[];dataset={};style={};listeners={};value='';hidden=false;text='';classList={add(){},remove(){}};
  constructor(tag){this.tag=tag;}
  set textContent(value){this.text=String(value);this.children=[];}
  get textContent(){return this.text+this.children.map(child=>child.textContent).join('');}
  set innerHTML(_){throw Error('Unsafe HTML rendering');}
  replaceChildren(...nodes){this.children=nodes;this.text='';}
  append(...nodes){this.children.push(...nodes);}
  addEventListener(name,listener){this.listeners[name]=listener;}
  setAttribute(){}
}
async function renderState(state){
  const html=readFileSync(new URL('../web/index.html',import.meta.url),'utf8');
  assert.match(html,/id="work-details"[\s\S]*?這次做了什麼[\s\S]*?id="resource-status"/);
  const elements=new Map([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
  const storage={getItem:()=>null,setItem(){},removeItem(){}};
  const ticks=[];
  await runBrowserApp({document:{getElementById:id=>elements.get(id),createElement:tag=>new Element(tag)},
    URLSearchParams,console,EventSource:class{addEventListener(){}close(){}},setInterval(fn){ticks.push(fn);},
    localStorage:storage,sessionStorage:storage,confirm:()=>false,crypto:{randomUUID:()=>randomBytes(16).toString('hex')},
    fetch:async path=>({ok:true,json:async()=>path==='/api/session'?{csrf:'test'}:state})});
  return {resources:elements.get('resource-status'),ticks};
}

test('append-only audit survives malformed lines, is scoped to work, and appears in the owner UI',async t=>{
  let service,web;
  t.after(async()=>{await web?.close();await service?.close();});
  const f=fixture(t,{workId:'work'}),path=join(f.repo,'note.txt');
  assert.deepEqual(readPermissionAudit(f.auditFile,'work'),[]);
  writeFileSync(path,'first');
  await f.run('write_path',{path,content:'replacement'});
  const prefix=readFileSync(f.auditFile,'utf8');
  appendFileSync(f.auditFile,'壞'.repeat(3000)+'\n{"workId":"work","tool":"run_command"}\n');
  const foreign={...JSON.parse(prefix),workId:'foreign',target:'MARKER_OTHER_WORK'};
  appendFileSync(f.auditFile,JSON.stringify(foreign)+'\n');
  for(let i=0;i<22;i++){
    const file=join(f.repo,'測試-'+i+'.txt');writeFileSync(file,'test');
    await f.run('read_path',{path:file});
  }
  await f.run('write_path',{path,content:'last write'});
  await f.run('run_command',{command:'node --version'});
  assert.ok(readFileSync(f.auditFile,'utf8').startsWith(prefix));
  assert.equal(readPermissionAudit(f.auditFile,'work',50).length,25);
  assert.deepEqual(readPermissionAudit(f.auditFile,'foreign'),[foreign]);
  const expected=readPermissionAudit(f.auditFile,'work');
  assert.equal(expected.length,20);assert.equal(expected[0].target,join(f.repo,'測試-4.txt'));
  assert.ok(expected.some(e=>e.backupPath));
  const models=createModels(),faux=fauxProvider({api:'machine-audit-web',tokensPerSecond:0});models.setProvider(faux.provider);
  service=new MainService({inboxFile:join(f.dir,'service.sqlite'),openWork:()=>openMain({directory:f.state,workId:'work',
    sources:[],models,authorize:async()=>({apiKey:'offline'}),permissions:{readRoots:[f.dir]},
    grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:3}})});
  const accessCode=randomBytes(32).toString('base64url');
  web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode,port:0});
  const login=await fetch(web.localOrigin+'/api/login',{method:'POST',headers:{Origin:web.origin,'Content-Type':'application/json'},
    body:JSON.stringify({code:accessCode})});
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const api=await fetch(web.localOrigin+'/api/state',{headers:{Cookie:cookie}});assert.equal(api.status,200);
  const state=await api.json();
  assert.deepEqual(state.permissionAudit,expected.map(({workId,backupPath,...entry})=>entry));
  assert.doesNotMatch(JSON.stringify(state.permissionAudit),/MARKER_OTHER_WORK|backupPath|workId/);
  const {resources,ticks}=await renderState(state);
  const details=()=>resources.children.find(node=>node.children[0]?.textContent==='權限紀錄（20）');
  const rendered=details();
  assert.equal(rendered.tag,'details');assert.equal(rendered.className,'resource-group');
  assert.match(rendered.children[1].textContent,/run_command.*node --version.*工作目錄/);
  assert.equal(rendered.children.length,21);
  rendered.open=true;
  ticks[0]();
  await new Promise(setImmediate);
  assert.equal(details().open,true);
  const futureEntry={...state.permissionAudit.at(-1),decision:'future-decision',outcome:'future-outcome'};
  const future=await renderState({...state,permissionAudit:[futureEntry]});
  assert.match(future.resources.textContent,/future-decision · future-outcome/);
  assert.equal(faux.state.callCount,0);
});
