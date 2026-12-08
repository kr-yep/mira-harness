import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {selectHostManager,switchHost} from '../scripts/manual-host.mjs';

const local={state:'running',origin:'http://127.0.0.1:8787',power:{mode:'system',state:'system'}};
function fixture(t){
  const base=mkdtempSync(join(tmpdir(),'mira-manual-runtime-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const runtime=join(base,'runtime'),workspace=join(base,'workspace'),project=join(base,'project');
  for(const dir of [runtime,workspace,project,...['src','scripts','config'].map(name=>join(runtime,name))])mkdirSync(dir);
  for(const name of ['package.json','package-lock.json'])writeFileSync(join(runtime,name),name==='package.json'?'{"type":"module"}':'{}');
  const marker=join(base,'imported'),calls=join(base,'calls.json');
  writeFileSync(join(runtime,'scripts','host.mjs'),`import {writeFileSync,appendFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(marker)},'loaded');
export async function manageHost(command,args){appendFileSync(${JSON.stringify(calls)},JSON.stringify({command,args})+'\\n');
return command==='stop'?{state:'stopped'}:${JSON.stringify(local)};}
`);
  const configPath=join(base,'host.json');
  const config={workspace:{root:workspace},projects:[{workspace:{root:project}}]};
  const save=(value=config,path=configPath)=>writeFileSync(path,JSON.stringify(value));save();
  return {base,runtime,workspace,project,marker,calls,config,save,p:{config:configPath,accessFile:join(base,'access.json'),port:8787}};
}
test('the ordinary manager is used and no host runtime is imported',async t=>{
  const f=fixture(t);delete f.config.documentRuntime;f.save();
  assert.equal(await selectHostManager(f.p),(await import('../scripts/host.mjs')).manageHost);
  assert.equal(existsSync(f.marker),false);
});
test('private config inside a writable root is rejected before import',async t=>{
  const f=fixture(t);f.p.config=join(f.project,'host.json');f.save(f.config,f.p.config);
  await assert.rejects(selectHostManager(f.p),/host-control-file-must-be-outside-workspace/);
  assert.equal(existsSync(f.marker),false);
});
test('injected manager needs no readable config and preserves legacy dispatch',async()=>{
  const commands=[];
  assert.deepEqual(await switchHost({config:'does-not-exist',accessFile:'does-not-exist',port:8787},false,
    async(command)=>{commands.push(command);return local;}),local);
  assert.deepEqual(commands,['status']);
});
