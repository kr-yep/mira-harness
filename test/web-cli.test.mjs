import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,existsSync,symlinkSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createWebAccess} from '../scripts/web.mjs';
import {readHostJson} from '../src/runtime/host/main-host.mjs';
test('web pairing file is generated outside model workspace, never overwritten, and rejects aliased control directories',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-web-access-')),workspace=join(root,'workspace');mkdirSync(workspace);
  t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-web-access-'));rmSync(root,{recursive:true,force:true});});
  const file=join(root,'access.json');createWebAccess(file,workspace);
  const first=readFileSync(file,'utf8'),data=await readHostJson(file,workspace);assert.match(data.code,/^[A-Za-z0-9_-]{43}$/);
  assert.throws(()=>createWebAccess(file,workspace),/EEXIST/);assert.equal(readFileSync(file,'utf8'),first);
  const bad=join(workspace,'access.json');assert.throws(()=>createWebAccess(bad,workspace),/outside-workspace/);assert.equal(existsSync(bad),false);
  symlinkSync(workspace,join(root,'alias'),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>createWebAccess(join(root,'alias','access.json'),workspace),/unsafe-access-directory/);
});
