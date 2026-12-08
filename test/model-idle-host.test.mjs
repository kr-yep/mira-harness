import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openModelIdle,qwenControl} from '../scripts/model-idle-host.mjs';
import {OTHER_LAUNCHER} from '../scripts/qwen-service.mjs';

function fixture(t,{provider='local-openai',qwen=true}={}){
  const dir=mkdtempSync(join(tmpdir(),'mira-idle-host-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config=join(dir,'host.json'),profile=join(dir,'manual-host.json');
  writeFileSync(config,JSON.stringify({grant:{provider}}));
  writeFileSync(profile,JSON.stringify({config,...(qwen?{qwenService:{stateFile:join(dir,'qwen','service.json')}}:{})}));
  let changed=0;const gates=[];
  const service={activeWorkCount:0,attachLocalModel(gate){gates.push(gate);return ()=>gates.splice(gates.indexOf(gate),1);},localModelChanged(){changed++;}};
  return {dir,config,profile,service,gates,get changed(){return changed;}};
}

test('only a profile that owns the Qwen service with a local Main enables idle release',t=>{
  const quiet={log:()=>{}};
  const off=fixture(t,{qwen:false});assert.equal(openModelIdle(off.profile,off.config,off.service,quiet),undefined);
  const cloud=fixture(t,{provider:'openai-codex'});assert.equal(openModelIdle(cloud.profile,cloud.config,cloud.service,quiet),undefined);
  const local=fixture(t);
  assert.throws(()=>openModelIdle(local.profile,join(local.dir,'other.json'),local.service,quiet),/model-profile-config-mismatch/);
  const opened=openModelIdle(local.profile,local.config,local.service,{manage:async()=>({state:'ready'}),log:()=>{}});
  assert.equal(local.gates.length,1);assert.equal(local.gates[0].state,'running');
  opened.close();assert.equal(local.gates.length,0);
});

test('a start refused because another launcher runs a verified Qwen waits for that model to answer; other refusals surface',async()=>{
  let refusal=OTHER_LAUNCHER,probes=0,clock=0;const actions=[];
  const manage=async action=>{actions.push(action);if(action==='start')throw Error(refusal);return {state:'not-owned'};};
  const timing={pause:async ms=>{clock+=ms;},now:()=>clock};
  // Still loading for two probes, then ready.
  await qwenControl({},manage,{...timing,probe:async()=>{if(++probes<3)throw Error('qwen-not-ready');}}).start();
  assert.equal(probes,3);assert.deepEqual(actions,['start']);
  // A model that never answers is not used.
  await assert.rejects(qwenControl({},manage,{...timing,probe:async()=>{throw Error('qwen-not-ready');}}).start(),/qwen-not-ready/);
  // Replaced containers or a wrong network are never bypassed, even while something is running.
  for(refusal of ['容器已更換，未變更其他服務。','Qwen 的隔離網路不符，未啟動任何服務。','上次恢復尚未確認，請先執行停止以完成服務恢復。']){
    let probed=false;
    await assert.rejects(qwenControl({},manage,{...timing,probe:async()=>{probed=true;}}).start(),{message:refusal});
    assert.equal(probed,false);
  }
  assert.equal(await qwenControl({},manage).stop(),false,'not this host\'s model');
  assert.equal(await qwenControl({},async()=>({state:'stopped'})).stop(),true);
});
