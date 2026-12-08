import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,linkSync,symlinkSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {manifest,call,finish,raw,result,registrations,setup} from './knowledge-tools.shared.mjs';
test('corrupt/poisoned index rebuilds in real Main without changing source versions or old current receipt',async t=>{
  let hit;
  const f=await setup(t,[...registrations(),call('knowledge_search',{datasetId:manifest.datasetId,query:'51',sourceIds:['memory']}),c=>{
    const r=result(c);hit=r.hits[0];return finish([r.receiptId]);}]);await f.main.run('first','Find current memory count.');
  const cache=join(f.options.directory,'.knowledge','work',hit.projectId,'cache',manifest.datasetId+'.json');writeFileSync(cache,JSON.stringify({digest:'invented',index:{lines:{memory:['POISON']}}}));
  await f.reopen();assert.equal(f.main.receipt('first').outcome.state,'answered');
  f.faux.setResponses([call('knowledge_rebuild',{datasetId:manifest.datasetId}),call('knowledge_search',{datasetId:manifest.datasetId,query:'51',sourceIds:['memory']}),
    c=>{const r=result(c);assert.ok(r.hits.length);assert.ok(r.hits.every(h=>h.version===hit.version&&h.hash===hit.hash&&!h.text.includes('POISON')));return finish([r.receiptId]);}]);
  assert.equal((await f.main.run('rebuilt','Rebuild and check real original excerpts.')).state,'answered');
});
test('tool schemas and workspace gates reject foreign project/provider, unreadable paths and OS traversal before source registration',async t=>{
  const f=await setup(t);const cases=[
    ['knowledge_search',{datasetId:'d',query:'記憶',projectId:'other',provider:'unauthorized'}],
    ['knowledge_register',{datasetId:'d',sourceId:'bad',path:'../../outside.txt'}],
    ['knowledge_register',{datasetId:'d',sourceId:'bad',path:'C:/secret.txt'}],
    ['knowledge_register',{datasetId:'d',sourceId:'bad',path:'not-admitted.md'}],
    ['knowledge_register',{datasetId:'d',sourceId:'bad',path:'.knowledge/raw.txt'}],
    ['knowledge_register',{datasetId:'d',sourceId:'bad',path:manifest.sources[0].path,expectedHash:'0'.repeat(64)}]
  ];
  for(let i=0;i<cases.length;i++){
    let error;f.faux.setResponses([call(...cases[i]),c=>{error=raw(c);return finish([],'blocked');}]);
    assert.equal((await f.main.run('deny'+i,'Reject an invalid capability request.')).state,'answered');
    assert.match(error,/not-readable|scope|policy|hash-conflict|validation|parameter|unexpected|additional|projectId|provider/i);
  }
  f.faux.setResponses([call('knowledge_list',{datasetId:'d'}),c=>{const r=result(c);assert.deepEqual(r.sources,[]);return finish([r.receiptId]);}]);
  assert.equal((await f.main.run('empty','Confirm no unauthorized registrations.')).state,'answered');
});
test('real workspace raw bytes preserve BOM/CRLF and deny linked or privately fenced files even if statically selected',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-knowledge-fences-'));
  writeFileSync(join(root,'source.txt'),Buffer.from('\ufeff原始\r\nEnglish\r\n'));mkdirSync(join(root,'private'));writeFileSync(join(root,'private','source.txt'),'private');
  const authority=new WorkAuthority(join(root,'work.sqlite'));const work=authority.create('work'),binding={workId:'work',revision:work.revision};
  const journal=new MainJournal(join(root,'journal.sqlite'),{id:'test',provider:'faux',model:'faux-1',maxCalls:10,expiresAt:Date.now()+1800000});
  t.after(()=>{journal.close();authority.close();rmSync(root,{recursive:true,force:true});});
  const workspace=new WorkspaceFiles(authority,journal,binding,{root,files:['source.txt','link.txt','private/source.txt'],writablePaths:['source.txt'],execution:'trusted-local',
    filePolicy:{readableRoots:['.'],writableRoots:['.'],allowedExtensions:['.txt'],excludedPaths:[],maxFiles:20},
    checks:[{id:'local',description:'local',executable:process.execPath,args:[],timeoutMs:1000}]},join(root,'state'));
  assert.deepEqual(workspace.knowledgeSource('source.txt').bytes,readFileSync(join(root,'source.txt')));workspace.protectPrivateRoot(join(root,'private'));
  for(const read of [()=>workspace.knowledgeSource('private/source.txt'),()=>workspace.workerSource('private/source.txt')])assert.throws(read,/not-readable/);
  assert.equal(workspace.knowledgeSourceAllowed('private/source.txt'),false);assert.match(workspace.readFiles(['private/source.txt']).files[0].error,/not-readable/);
  assert.ok(!workspace.listFiles().files.some(f=>f.path.startsWith('private/')));
  linkSync(join(root,'source.txt'),join(root,'link.txt'));assert.throws(()=>workspace.knowledgeSource('link.txt'));rmSync(join(root,'link.txt'));
  try{symlinkSync(join(root,'source.txt'),join(root,'link.txt'));assert.throws(()=>workspace.knowledgeSource('link.txt'));}
  catch(error){if(!['EPERM','EACCES'].includes(error.code))throw error;t.diagnostic('OS denied creating a symlink; hardlink and all other fences were checked.');}
});
