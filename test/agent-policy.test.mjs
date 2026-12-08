import test from 'node:test';
import assert from 'node:assert/strict';
import {loadAgentPolicy,parseAgentPolicy,renderAgentPolicy} from '../src/runtime/main/agent-policy.ts';

test('main and sub receive shared principles but distinct responsibilities',()=>{
 const {policy,main,sub}=loadAgentPolicy();
 for(const r of policy.shared){assert.ok(main.includes(r.text));assert.ok(sub.includes(r.text));}
 for(const r of policy.main){assert.ok(main.includes(r.text));assert.ok(!sub.includes(r.text));}
 for(const r of policy.sub){assert.ok(sub.includes(r.text));assert.ok(!main.includes(r.text));}
 assert.throws(()=>renderAgentPolicy(policy,'source-brief'),/invalid-agent-role/);
});
test('malformed, duplicate, oversized and source-free policies fail before model use',()=>{
 const {policy}=loadAgentPolicy();
 for(const change of [p=>{p.revision=0;},p=>{p.sub[0].id=p.main[0].id;},p=>{p.shared[0].sourceRefs=[];},
  p=>{p.main[0].text='x'.repeat(2049);},p=>{p.sub[0].id=123;},p=>{p.newGrant=true;}]){
  const bad=structuredClone(policy);change(bad);assert.throws(()=>parseAgentPolicy(bad),/invalid-agent-policy/);
 }
});
test('the live policy is short, has no revision label and every source anchor exists',async()=>{
 const {readFileSync}=await import('node:fs');
 const {policy,main,sub}=loadAgentPolicy();
 assert.equal(policy.revision,10);
 assert.deepEqual(policy.shared.map(r=>r.id),['honesty','privacy']);
 assert.deepEqual(policy.main.map(r=>r.id),['owner-goal','autonomy','delegation','memory']);
 assert.deepEqual(policy.sub.map(r=>r.id),['scope','report']);
 assert.ok(main.startsWith('Mira main policy:\n')&&sub.startsWith('Mira sub policy:\n'),'no revision number in the text Main sees');
 assert.ok(main.length<1400&&sub.length<900,main.length+' '+sub.length);
 for(const rule of [...policy.shared,...policy.main,...policy.sub])for(const ref of rule.sourceRefs){
  const [file,anchor]=ref.split('#'),doc=readFileSync(new URL('../'+file,import.meta.url),'utf8');
  if(anchor)assert.ok(doc.includes('id="'+anchor+'"'),ref);
 }
});
