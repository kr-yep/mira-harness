import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {loadModelSelectionGuide} from '../src/runtime/main/model-selection.ts';
const now=Date.parse('2026-11-17T02:00:00Z');
const agent=models=>({agents:{'pi-agent':{models:Object.fromEntries(models.map(id=>[id,'openai']))}}});
test('task-specific guidance is delivered once per exact model with no price data',()=>{
 const r=loadModelSelectionGuide()(agent(['openai-codex/gpt-6.1-sol:medium','openai-codex/gpt-6.1-sol:high','openai-codex/gpt-6-astra:xhigh']),now);
 assert.equal(r.profiles['pi-agent'].length,2);
 assert.match(r.profiles['pi-agent'][0].positioning,/程式/);assert.ok(r.profiles['pi-agent'][1].taskFit.length);
 assert.doesNotMatch(JSON.stringify(r),/apiReference|inputUsd|outputUsd|cachedInputUsd|per-million-tokens/);
 assert.match(r.guidance.selection,/任務目標/);
});
test('Gemini versions and mixed-model Orchestrator remain distinct task candidates',()=>{
 const r=loadModelSelectionGuide()({agy:{models:{'gemini-4-hydrogen-xhigh':'gemini','gemini-4-argon-high':'gemini','gemini-pro-orchestrator-g1-pro':'gemini'}}},now);
 assert.deepEqual(r.profiles.agy.map(x=>x.model),['gemini-4-hydrogen','gemini-4-argon','gemini-pro-orchestrator-g1-pro']);
 assert.match(r.profiles.agy[2].tradeoff,/內部可能換模型/);
});
test('unprofiled versions/providers never inherit another version capabilities',()=>{
 const r=loadModelSelectionGuide()(agent(['other/gpt-6.1-sol:high','openai-codex/gpt-6.3-sol:high']),now);
 for(const row of r.profiles['pi-agent']){assert.equal(row.state,'unprofiled');assert.equal(row.positioning,null);}
});
test('native Fable 5.2 is profiled for deep research and long tasks, and dated guidance can request review',()=>{
 const workers={agents:{'claude-agent':{models:{'claude-fable-5-2:high':'anthropic'}}}},guide=loadModelSelectionGuide();
 const card=guide(workers,now).profiles['claude-agent'][0];assert.equal(card.model,'claude-fable-5-2');
 assert.match(card.positioning,/高難度推理/);assert.match(card.taskFit.join(' '),/多步深度研究/);
 assert.equal(guide(workers,Date.parse('2027-01-07T00:00:00Z')).reviewRequired,true);
});
test('guidance cannot reintroduce filtered options or mutate the inventory',()=>{
 const workers=agent(['openai-codex/gpt-6-luna:medium']),before=JSON.stringify(workers),guide=loadModelSelectionGuide();
 assert.deepEqual(guide({agents:{'pi-agent':{models:{}}}},now).profiles,{});
 assert.equal(guide(workers,now).profiles['pi-agent'].length,1);assert.equal(JSON.stringify(workers),before);
});
test('all maintained cards contain task fit, exact identity and sources, with prices removed at source',()=>{
 const d=JSON.parse(readFileSync(new URL('../config/model-selection-cards.json',import.meta.url)));const seen=new Set();
 assert.equal(d.cards.length,26);assert.doesNotMatch(JSON.stringify(d),/apiReference|inputUsd|outputUsd|cachedInputUsd/);
 for(const c of d.cards){const key=c.provider+'/'+c.model;assert.ok(!seen.has(key));seen.add(key);
  assert.ok(c.positioning&&c.taskFit.length&&c.tradeoff&&c.basis);assert.ok(c.sources.every(s=>s.startsWith('https://')));}
});
test('the 2026-12-07 cards name each vendor\'s usual and strongest review model',()=>{
 const r=loadModelSelectionGuide()({agy:{models:{'gemini-4-neon-xhigh':'gemini','gemini-4-carbon-high':'gemini'}},
  agents:{'pi-review':{models:{'openai-codex/gpt-6.2-sol:max':'openai','openai-codex/gpt-6.2-astra:max':'openai'}}}},Date.parse('2026-12-07T12:00:00Z'));
 assert.deepEqual(r.profiles.agy.map(x=>x.model),['gemini-4-neon','gemini-4-carbon']);
 assert.ok(r.profiles.agy.every(x=>x.state!=='unprofiled'));assert.ok(r.profiles['pi-review'].every(x=>x.state!=='unprofiled'));
 assert.match(r.profiles.agy[1].positioning,/最強/);assert.match(r.profiles['pi-review'][1].positioning,/最強/);
 assert.equal(r.reviewRequired,false);assert.match(r.guidance.effort,/set_review_strength/);
});
