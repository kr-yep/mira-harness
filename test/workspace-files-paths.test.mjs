import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
import {artifactPath} from '../src/runtime/artifacts/artifact-file.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';

const pass={state:'passed',exitCode:0,stdout:'pass',stderr:'',wallMs:1};
function setup(t){
  const directory=mkdtempSync(join(tmpdir(),'mira-files-')),root=join(directory,'project'),state=join(directory,'state');
  mkdirSync(join(root,'documents'),{recursive:true});mkdirSync(state);
  writeFileSync(join(root,'documents','notes.md'),'old notes\n');writeFileSync(join(root,'documents','protected.md'),'read only\n');
  const binding={workId:'work',revision:1},grant={id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:2};
  const authority=new WorkAuthority(join(directory,'work.sqlite'));authority.create('work');
  const journal=new MainJournal(join(directory,'main.sqlite'),grant);
  const scope={root,files:['documents/notes.md','documents/protected.md'],writablePaths:['documents/notes.md'],execution:'trusted-local',
    checks:[{id:'format',description:'document format',executable:process.execPath,args:['check.mjs'],timeoutMs:5000}],
    filePolicy:{readableRoots:['documents'],writableRoots:['documents'],allowedExtensions:['.md','.txt'],excludedPaths:[],maxFiles:128}};
  const files=new WorkspaceFiles(authority,journal,binding,scope,state,async()=>pass);
  t.after(()=>{journal.close();authority.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-files-'));rmSync(directory,{recursive:true,force:true});});
  return {root,files};
}
const text=s=>Buffer.from(s,'utf8');

test('Windows 8.3 short names are refused as path segments',{skip:process.platform!=='win32'},t=>{
  const f=setup(t);
  for(const name of ['documents/CREDEN~1/token.txt','RUNTIM~1/x.md','documents/PROTEC~2.MD'])
    assert.throws(()=>artifactPath(f.root,name),/artifact-path-denied/,name);
  assert.equal(f.files.readFiles(['documents/PROTEC~1.MD']).files[0].error?.length>0,true);
});

test('one line longer than a page is cut at a character boundary and the file counts as read',async t=>{
  const f=setup(t);
  writeFileSync(join(f.root,'documents','long.md'),'a'.repeat(70000));
  writeFileSync(join(f.root,'documents','wide.md'),'中'.repeat(30000));
  const [long]=f.files.readFiles(['documents/long.md']).files;
  assert.equal(long.lineTruncated,true);assert.equal(long.text.length,32768);
  const [wide]=f.files.readFiles(['documents/wide.md']).files;
  assert.equal(wide.lineTruncated,true);
  assert.ok(Buffer.byteLength(wide.text)<=32768&&!wide.text.includes('�'));
  assert.equal(wide.text.length,10922);
  assert.deepEqual((await f.files.write([{path:'documents/long.md',bytes:text('short')}],'read',{drafter:'main'})).written,['documents/long.md']);
});

test('a read refused as too large does not count as read',async t=>{
  const f=setup(t);
  for(const name of ['a','b','c'])writeFileSync(join(f.root,'documents',name+'.md'),(name+'x'.repeat(99)+'\n').repeat(500));
  assert.throws(()=>f.files.readFiles(['documents/a.md','documents/b.md','documents/c.md'],1,500),/read-too-large/);
  await assert.rejects(f.files.write([{path:'documents/a.md',bytes:text('new')}],'read',{drafter:'main'}),/not-read: documents\/a.md/);
  f.files.readFiles(['documents/a.md'],1,10);
  assert.deepEqual((await f.files.write([{path:'documents/a.md',bytes:text('new')}],'read',{drafter:'main'})).written,['documents/a.md']);
});

test('a case-only variant of a read-only profile file is not writable on Windows',{skip:process.platform!=='win32'},t=>{
  const f=setup(t);
  assert.equal(f.files.writable('documents/protected.md'),false);
  assert.equal(f.files.writable('Documents/Protected.md'),false);
  assert.equal(f.files.writable('Documents/Notes.md'),true);
  assert.equal(f.files.readable('DOCUMENTS/PROTECTED.MD'),true);
});
