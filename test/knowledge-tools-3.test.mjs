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
// Real files, SQLite authority/journals and registered tools. Faux controls model scheduling, not retrieval or authorization.
test('real Main imports all seven frozen sources, delivers checked original citation, and replays unchanged without inference',async t=>{
  let citation,receipt;
  const f=await setup(t,[...registrations(),call('knowledge_search',{datasetId:manifest.datasetId,query:'51 記憶',sourceIds:['memory']}),
    c=>{const r=result(c);assert.equal(r.noAnswer,false);assert.ok(r.hits.length);citation=r.hits[0];receipt=r.receiptId;return finish([receipt]);}]);
  const outcome=await f.main.run('import','Import this authorized dataset and cite the memory acceptance source.');
  assert.equal(outcome.state,'answered');assert.match(citation.text,/51/);assert.equal(citation.sourceId,'memory');
  assert.equal(citation.hash,manifest.sources.find(s=>s.id==='memory').sha256);assert.match(citation.projectId,/^p-[a-f0-9]{64}$/);
  const count=f.faux.state.callCount;await f.reopen();assert.deepEqual(await f.main.run('import','Import this authorized dataset and cite the memory acceptance source.'),outcome);
  assert.equal(f.faux.state.callCount,count);assert.deepEqual(f.main.receipt('import').outcome,outcome);
  f.faux.setResponses([call('knowledge_list',{datasetId:manifest.datasetId}),c=>{const r=result(c);
    assert.equal(r.sources.filter(s=>s.status==='included').length,6);assert.equal(r.sources.filter(s=>s.status==='withdrawn').length,1);
    return finish([r.receiptId]);}]);assert.equal((await f.main.run('list','Check current dataset membership.')).state,'answered');
});
