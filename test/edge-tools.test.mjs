import {existsSync,mkdirSync} from 'node:fs';
import {test,assert,call,finish,getCurrentTools,join,lastResult,setup,writeFileSync} from './main.shared.mjs';

const releaseEngine=new URL('../target/release/'+(process.platform==='win32'?'mira-edge.exe':'mira-edge'),import.meta.url);
const workspace=root=>({root,files:['source.txt','oversize.txt'],writablePaths:['oversize.txt'],execution:'trusted-local',
  checks:[{id:'node',description:'Node version',executable:process.execPath,args:['--version'],timeoutMs:1000}]});
const offered=c=>getCurrentTools(c.messages).map(tool=>tool.name);

function edgeFlag(t,value){
  const before=process.env.MIRA_EDGE;
  process.env.MIRA_EDGE=value;
  t.after(()=>{if(before===undefined)delete process.env.MIRA_EDGE;else process.env.MIRA_EDGE=before;});
}

test('edge_search requires both opt-in and a workspace',async t=>{
  edgeFlag(t,'0');
  const f=await setup(t,[c=>{
    assert.ok(offered(c).includes('read_files'));
    assert.ok(!offered(c).includes('edge_search'));
    assert.ok(!c.systemPrompt?.includes('Use edge_search'));
    return finish();
  },c=>{
    assert.ok(!offered(c).includes('edge_search'));
    assert.ok(!c.systemPrompt?.includes('Use edge_search'));
    return finish();
  }]);
  f.options.workspace=workspace(f.dir);
  await f.reopen();
  assert.equal((await f.main.run('disabled','check tools')).state,'answered');
  process.env.MIRA_EDGE='1';
  delete f.options.workspace;
  await f.reopen();
  assert.equal((await f.main.run('no-workspace','check tools again')).state,'answered');
});

test('Main uses the release engine for counts, original lines, and inclusive selections', {skip:!existsSync(releaseEngine)},async t=>{
  edgeFlag(t,'1');
  const f=await setup(t,[c=>{
    assert.ok(offered(c).includes('edge_search'));
    assert.match(c.systemPrompt??JSON.stringify(c),/Use edge_search/);
    return call('edge_search',{paths:['source.txt'],queries:['STRASSE','甲','unknown'],radius:0,limit:1});
  },c=>{
    assert.deepEqual(lastResult(c),{
      matches:[{query:'STRASSE',count:2,shown:1},{query:'甲',count:1,shown:1},{query:'unknown',count:0,shown:0}],
      excerpts:[{path:'source.txt',start:2,lines:['Die Straße']},{path:'source.txt',start:3,lines:['甲：原文字元']}],
      totalLines:5,returnedLines:2,truncated:true,
    });
    assert.ok(!JSON.stringify(c.messages).includes('UNSHOWN_SOURCE_LINE'));
    return call('edge_search',{select:[{path:'source.txt',start:3,end:4}]});
  },c=>{
    assert.deepEqual(lastResult(c),{matches:[],excerpts:[{path:'source.txt',start:3,lines:['甲：原文字元','STRASSE again']}],
      totalLines:5,returnedLines:2,truncated:false});
    return finish('verified');
  }]);
  f.options.workspace=workspace(f.dir);
  writeFileSync(f.source,'header\r\nDie Straße\r\n甲：原文字元\r\nSTRASSE again\r\nUNSHOWN_SOURCE_LINE\r\n');
  await f.reopen();
  assert.equal((await f.main.run('lookup','Find terms and verify lines')).message,'verified');
});

test('edge_search rejects excluded paths, masks private excerpts, and caps receipts', {skip:!existsSync(releaseEngine)},async t=>{
  edgeFlag(t,'1');
  const f=await setup(t,[call('edge_search',{paths:['source.txt','private/hidden.txt'],queries:['hidden']}),
  c=>{
    assert.match(JSON.stringify(c.messages.at(-1)),/not-readable/);
    assert.ok(!JSON.stringify(c.messages).includes('HIDDEN_FILE_BODY'));
    return call('edge_search',{select:[{path:'source.txt',start:1,end:1}]});
  },c=>{
    assert.match(lastResult(c).excerpts[0].lines[0],/^contact: \[PRIVATE_\d+\]$/);
    assert.ok(!JSON.stringify(c.messages).includes('local-secret@example.com'));
    return call('edge_search',{paths:['oversize.txt'],queries:['long-line'],radius:0});
  },c=>{
    assert.match(JSON.stringify(c.messages.at(-1)),/edge-search-result-too-large/);
    return finish('bounded');
  }],{conversationModes:()=>({privacy:true,discussion:false})});
  f.options.workspace=workspace(f.dir);
  mkdirSync(join(f.dir,'private'));
  writeFileSync(join(f.dir,'private','hidden.txt'),'HIDDEN_FILE_BODY');
  writeFileSync(f.source,'contact: local-secret@example.com');
  writeFileSync(join(f.dir,'oversize.txt'),'long-line '+'甲'.repeat(24000));
  await f.reopen();
  assert.equal((await f.main.run('limits','Check boundaries')).message,'bounded');
});
