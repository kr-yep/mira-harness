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
test('separate projects cannot retrieve each other catalog',async t=>{
  const a=await setup(t,[...registrations(),call('knowledge_search',{datasetId:manifest.datasetId,query:'51',sourceIds:['memory']}),c=>{assert.equal(result(c).noAnswer,false);return finish();}],'one');
  await a.main.run('a','Register in project one.');
  const b=await setup(t,[call('knowledge_search',{datasetId:manifest.datasetId,query:'51'}),c=>{assert.equal(result(c).noAnswer,true);return finish();}],'two');
  assert.equal((await b.main.run('b','Do not reuse project one data.')).state,'answered');
});
