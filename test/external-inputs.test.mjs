import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {installedInputs} from '../qualification/lib/external-inputs.mjs';

test('external input hash remains exact across reused scratch buffer, short tails and empty files',t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-external-inputs-'));t.after(()=>rmSync(root,{recursive:true,force:true}));mkdirSync(join(root,'nested'));
  const values=new Map([['z.bin',Buffer.alloc(1024*1024+23,0xab)],['a.bin',Buffer.from('中😀\0tail')],['nested/empty',Buffer.alloc(0)],['nested/short',Buffer.from([0,1,255])]]);
  for(const [path,bytes] of values)writeFileSync(join(root,path),bytes);
  const roots=[{label:'sdk',path:root}],observed=installedInputs(roots);
  assert.deepEqual(observed.map(f=>f.path),['sdk/a.bin','sdk/nested/empty','sdk/nested/short','sdk/z.bin']);
  for(const row of observed){const bytes=values.get(row.path.slice(4));assert.equal(row.bytes,bytes.length);assert.equal(row.sha256,createHash('sha256').update(bytes).digest('hex'));assert.equal(row.location,resolve(root,row.path.slice(4)));}
  assert.deepEqual(installedInputs(roots),observed);assert.deepEqual(installedInputs([]),[]);
});

test('external input root and link rejections retain their original errors',t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-external-inputs-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'target'));symlinkSync(join(root,'target'),join(root,'link'),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>installedInputs([{label:'linked',path:join(root,'link')}]),/qualification-external-link:linked/);
  assert.throws(()=>installedInputs([{label:'bad',path:'relative'}]),/qualification-external-root/);
  assert.throws(()=>installedInputs([{label:'missing',path:join(root,'missing')}]),{code:'ENOENT'});
  assert.throws(()=>installedInputs([{label:'same',path:join(root,'target')},{label:'same',path:root}]),/qualification-external-root/);
});
