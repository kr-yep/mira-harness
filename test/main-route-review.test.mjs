import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,unlinkSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {mainRouteStatus,switchMainRoute,judge} from '../scripts/main-route.mjs';

// Regression tests for the second native Opus 5.5/xhigh review (main-matrix-20261118/review-p5), selector items #11-#14.
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mira-main-route-review-'));
  t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-main-route-review-'));rmSync(root,{recursive:true,force:true});});
  const config=provider=>({directory:root+'/state',workId:'one',grant:{id:'g-'+provider,provider,model:'m',expiresAt:1,maxCalls:1}});
  const active=join(root,'host.json'),agy=join(root,'agy.json'),profilePath=join(root,'profile.json');
  writeFileSync(active,JSON.stringify(config('openai-codex')));writeFileSync(agy,JSON.stringify(config('agy-cli')));
  const profile={config:active,mainRoutes:{agy:{config:agy}}};writeFileSync(profilePath,JSON.stringify(profile));
  return {root,active,agy,profilePath,profile};
}
const calls=[];
const deps=(over={})=>{calls.length=0;return {manage:async a=>{calls.push(a);return a==='status'?{state:'running'}:{state:'stopped'};},hostArgs:[],confirmStop:async()=>true,
  validate:async()=>({}),observe:async()=>({ok:true,reason:'ok'}),transition:async(from,to)=>{calls.push('transition');return {state:'committed',from,to};},...over};};

test('unknown usage never counts as within the reserve (#11)',()=>{
  const view=windows=>judge({state:'observed',windows});
  for(const bad of [[{id:'w'}],[{id:'w',usedPercent:undefined}],[{id:'w',usedPercent:Number.NaN}],[{id:'w',usedPercent:'10'}],[{id:'a',usedPercent:5},{id:'b'}]])
    assert.equal(view(bad).ok,false,JSON.stringify(bad));
  assert.equal(view([{id:'a',usedPercent:0},{id:'b',usedPercent:79.9}]).ok,true);
});
test('"available" means "will start": a candidate the real loader refuses is never offered and never stops the host (#13)',async t=>{
  const f=fixture(t);
  const rows=await mainRouteStatus(f.profile,{observe:async()=>({ok:true,reason:'ok'}),validate:async()=>{throw Error('agy-cli-main-requires-agy-quota-observation');}});
  const agy=rows.find(r=>r.id==='agy');assert.equal(agy.state,'unavailable');assert.match(agy.reason,/無法啟動.*quota-observation/);
  const before=readFileSync(f.profilePath,'utf8');
  await assert.rejects(switchMainRoute(f.profilePath,f.profile,'agy',deps({validate:async()=>{throw Error('agy-cli-main-requires-agy-quota-observation');}})),/無法啟動/);
  assert.deepEqual(calls,[],'nothing was asked of the host: not even a status read, let alone a stop');assert.equal(readFileSync(f.profilePath,'utf8'),before);
  const ok=await mainRouteStatus(f.profile,{observe:async()=>({ok:true,reason:'ok'}),validate:async()=>({})});assert.equal(ok.find(r=>r.id==='agy').state,'available');
});
test('a host already reported as stopped is switched without another stop (#14)',async t=>{
  const f=fixture(t);await switchMainRoute(f.profilePath,f.profile,'agy',deps({manage:async a=>{calls.push(a);return {state:'stopped'};}}));
  assert.deepEqual(calls,['status']);
});
