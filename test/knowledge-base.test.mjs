// Repair notes: use the named export and literal terms present in the frozen sources;
// compare snippets to complete original lines, and expect canonical-byte corruption
// to fail closed. Run results belong to the qualification evidence, not this header.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KnowledgeBase } from '../src/runtime/knowledge/knowledge-base.ts';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const packetDir = path.join(testDir, 'fixtures', 'knowledge-base');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function loadPacket() {
  const manifestBytes = await readFile(path.join(packetDir, 'manifest.json'));
  assert.equal(sha256(manifestBytes), '0d910310d34604288e513d76163eccfc8cfa0f8ecae425d0eb947d94d9bb616e');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.datasetId, 'mira-engineering-corpus');

  const sources = new Map();
  for (const item of manifest.sources) {
    assert.match(item.path, /^test\/fixtures\/knowledge-base\/materials\/[^/]+$/);
    assert.ok(!path.isAbsolute(item.path));
    assert.ok(!item.path.split(/[\\/]/).includes('..'));
    const bytes = await readFile(path.join(packetDir, 'materials', path.basename(item.path)));
    assert.equal(sha256(bytes), item.sha256, `frozen source hash: ${item.id}`);
    sources.set(item.id, { ...item, bytes });
  }
  assert.equal(sources.size, 7);
  assert.equal([...sources.values()].filter(source => source.status === 'included').length, 6);
  assert.equal([...sources.values()].filter(source => source.status === 'withdrawn').length, 1);
  return { manifest, sources };
}

async function fresh(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'knowledge-base-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('host pinned byte reads retain BOM/CRLF and reject old, withdrawn or unpermitted versions',async t=>{
  const directory=await fresh(t),kb=new KnowledgeBase(directory,'input-files'),datasetId='private-inputs',sourceId='source.v1';
  const original=Buffer.from('\uFEFF第一行\r\nsecond\r\n');
  kb.register({datasetId,sourceId,path:'opaque/source.txt',bytes:original});
  const source=kb.metadata(datasetId)[0],ref={datasetId,sourceId,version:source.version,hash:source.hash};
  assert.deepEqual(kb.readSourceBytes(ref),original);
  assert.throws(()=>kb.readSourceBytes({...ref,permittedSourceIds:[]}),/not-readable/);
  assert.throws(()=>kb.readSourceBytes({...ref,hash:'0'.repeat(64)}),/not-readable/);
  assert.throws(()=>kb.readSourceBytes({...ref,version:0}),/invalid-knowledge-blob-reference/);
  kb.register({datasetId,sourceId,path:'opaque/source.txt',bytes:Buffer.from('changed')});
  assert.throws(()=>kb.readSourceBytes(ref),/not-readable/);
  const next=kb.metadata(datasetId)[0];assert.equal(kb.readSourceBytes({...ref,version:next.version,hash:next.hash}).toString(),'changed');
  kb.withdraw(datasetId,sourceId,'Owner withdrawal');
  assert.throws(()=>kb.readSourceBytes({...ref,version:next.version,hash:next.hash}),/not-readable/);
});

async function seed(kb, manifest, sources, datasetId = manifest.datasetId) {
  for (const source of sources.values()) {
    kb.register({
      datasetId,
      sourceId: source.id,
      path: `materials/${source.id}.md`,
      bytes: source.bytes,
      documentDate: source.documentDate ?? undefined,
      topics: source.topics,
      originPath: source.originPath
    });
    if (source.status === 'withdrawn') kb.withdraw(datasetId, source.id, 'fixture withdrawal');
  }
}

function hitFor(result, sourceId) {
  const hit = result.hits.find(item => item.sourceId === sourceId);
  assert.ok(hit, `expected hit from ${sourceId}`);
  return hit;
}

function assertHitIsCompleteOriginalLines(hit, bytes) {
  const raw = bytes.toString('utf8');
  const lines = raw.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  assert.ok(Number.isInteger(hit.startLine) && hit.startLine >= 1);
  assert.ok(Number.isInteger(hit.endLine) && hit.endLine >= hit.startLine);
  assert.equal(hit.text, lines.slice(hit.startLine - 1, hit.endLine).join(''));
}

test('indexes frozen sources, retrieves literal evidence, and scopes withdrawal to its dataset', async t => {
  const { manifest, sources } = await loadPacket();
  const kb = new KnowledgeBase(await fresh(t), 'project-a');
  await seed(kb, manifest, sources);

  const event = kb.search({ datasetId: manifest.datasetId, query: '51' });
  const memoryHit = hitFor(event, 'memory');
  assert.match(memoryHit.text, /51 次 completed Sol／medium、437\.0 秒、953,487 SDK total tokens/);
  assertHitIsCompleteOriginalLines(memoryHit, sources.get('memory').bytes);

  const costHit = hitFor(kb.search({ datasetId: manifest.datasetId, query: 'US$50' }), 'cost');
  assert.match(costHit.text, /現有上限 US\$50/);
  assertHitIsCompleteOriginalLines(costHit, sources.get('cost').bytes);

  const distinctWork = kb.search({ datasetId: manifest.datasetId, query: '17 次 Main' });
  const s2Hit = hitFor(distinctWork, 's2');
  assert.match(s2Hit.text, /17 次 Main、2 次 Google/);
  assert.ok(!s2Hit.text.includes('46 Main+1 Pi'));

  assert.equal(kb.search({ datasetId: manifest.datasetId, query: '不存在的字串' }).noAnswer, true);
  const withdrawn = sources.get('recovery');
  assert.equal(kb.search({ datasetId: manifest.datasetId, query: 'Shift+Enter', sourceIds: ['recovery'] }).hits.length, 0);
  kb.register({ datasetId: 'another-dataset', sourceId: 'recovery', path: 'recovery.md', bytes: withdrawn.bytes });
  assert.ok(kb.search({ datasetId: 'another-dataset', query: 'Shift+Enter' }).hits.length);

  kb.register({ datasetId: manifest.datasetId, sourceId: 'recovery', path: 'recovery.md', bytes: withdrawn.bytes });
  assert.equal(kb.list(manifest.datasetId).find(item => item.sourceId === 'recovery').status, 'withdrawn');
  kb.markMissing(manifest.datasetId, 'recovery');
  assert.equal(kb.list(manifest.datasetId).find(item => item.sourceId === 'recovery').status, 'withdrawn');
});

test('matches English whole words, Han substrings, metadata filters, and separate conflicting copies', async t => {
  const kb = new KnowledgeBase(await fresh(t), 'project-a');
  const datasetId = 'synthetic';
  kb.register({ datasetId, sourceId: 'only-costly', path: 'a.md', bytes: Buffer.from('costly costed\n'), topics: ['用量與成本'] });
  kb.register({ datasetId, sourceId: 'whole-cost', path: 'b.md', bytes: Buffer.from('COST\n中文記憶接續驗收。\n'), topics: ['其他'] });

  const english = kb.search({ datasetId, query: 'cost' });
  assert.ok(english.hits.some(hit => hit.sourceId === 'whole-cost'));
  assert.ok(!english.hits.some(hit => hit.sourceId === 'only-costly'));
  const filtered = kb.search({ datasetId, query: '記憶接續', topics: ['其他'] });
  assert.ok(filtered.hits.some(hit => hit.sourceId === 'whole-cost'));
  assert.ok(!filtered.hits.some(hit => hit.sourceId === 'only-costly'));

  const crlf = Buffer.from('costly\r\n記憶接續驗收。\r\n');
  kb.register({ datasetId, sourceId: 'crlf', path: 'crlf.md', bytes: crlf });
  const crlfHit = hitFor(kb.search({ datasetId, query: 'costly' }), 'crlf');
  assertHitIsCompleteOriginalLines(crlfHit, crlf);
  assert.ok(crlfHit.text.includes('\r\n'));

  const claimA = Buffer.from('The confirmed figure is 17.\n');
  const claimB = Buffer.from('The confirmed figure is 19.\n');
  kb.register({ datasetId, sourceId: 'claim-a', path: 'claim-a.md', bytes: claimA });
  kb.register({ datasetId, sourceId: 'claim-b', path: 'claim-b.md', bytes: claimB });
  const conflicts = kb.search({ datasetId, query: 'confirmed figure' });
  assert.ok(conflicts.hits.some(hit => hit.sourceId === 'claim-a' && hit.text.includes('17')));
  assert.ok(conflicts.hits.some(hit => hit.sourceId === 'claim-b' && hit.text.includes('19')));
});

test('tracks metadata revisions separately from content versions and invalidates citations', async t => {
  const directory = await fresh(t);
  const kb = new KnowledgeBase(directory, 'project-a');
  const datasetId = 'versions';
  const original = Buffer.from('alpha original\n');
  const changed = Buffer.from('alpha corrected\n');
  kb.register({ datasetId, sourceId: 's', path: 's.md', bytes: original, documentDate: '2026-10-10', eventDates: ['2026-10-09'], topics: ['old'] });
  const oldHit = hitFor(kb.search({ datasetId, query: 'original' }), 's');
  assert.equal(kb.validateCitation(oldHit), true);
  const initial = kb.list(datasetId).find(item => item.sourceId === 's');

  const parallel = new KnowledgeBase(directory, 'project-a');
  kb.register({ datasetId, sourceId: 's', path: 's.md', bytes: original, documentDate: '2026-10-11', eventDates: ['2026-10-08'], topics: ['new'] });
  const metadataChanged = kb.list(datasetId).find(item => item.sourceId === 's');
  assert.equal(metadataChanged.version, initial.version);
  assert.ok(metadataChanged.revision > initial.revision);
  assert.equal(kb.validateCitation(oldHit), false);

  kb.register({ datasetId, sourceId: 's', path: 's.md', bytes: changed });
  assert.ok(kb.list(datasetId).find(item => item.sourceId === 's').version > initial.version);
  assert.ok(parallel.search({ datasetId, query: 'corrected' }).hits.length);

  kb.register({ datasetId, sourceId: 's', path: 's.md', bytes: original });
  const rolledBack = kb.list(datasetId).find(item => item.sourceId === 's');
  assert.ok(rolledBack.version > initial.version + 1);
  assert.ok(rolledBack.history.length >= 3);
  assert.equal(kb.validateCitation(oldHit), false);

  const currentHit = hitFor(kb.search({ datasetId, query: 'original' }), 's');
  kb.markMissing(datasetId, 's');
  assert.equal(kb.validateCitation(currentHit), false);
  kb.register({ datasetId, sourceId: 's', path: 's.md', bytes: original });
  assert.equal(kb.list(datasetId).find(item => item.sourceId === 's').status, 'included');
});

test('preserves raw-byte hashes, including BOM, and requires fatal UTF-8 decoding', async t => {
  const kb = new KnowledgeBase(await fresh(t), 'project-a');
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('BOM source\n')]);
  kb.register({ datasetId: 'raw', sourceId: 'bom', path: 'bom.md', bytes });
  assert.equal(kb.list('raw').find(item => item.sourceId === 'bom').hash, sha256(bytes));
  assert.throws(() => kb.register({ datasetId: 'raw', sourceId: 'invalid', path: 'invalid.md', bytes: Buffer.from([0xc3, 0x28]) }));
});

test('search reuses a valid disk index after reopen and repairs corruption; rebuild discards a matching digest', async t => {
  const { manifest, sources } = await loadPacket();
  const directory = await fresh(t);
  const kb = new KnowledgeBase(directory, 'project-a');
  await seed(kb, manifest, sources);
  const { datasetId } = manifest;
  const before = kb.snapshot(datasetId);
  const cache = path.join(directory, 'project-a', 'cache', `${datasetId}.json`);
  const query = { datasetId, query: '51' };
  const expected = kb.search(query);
  assert.ok(expected.hits.length);
  const valid = await readFile(cache, 'utf8');

  const reopened = new KnowledgeBase(directory, 'project-a');
  const reused = t.mock.method(reopened, 'derive');
  assert.deepEqual(reopened.search(query), expected);
  assert.equal(reopened.search({ ...query, topics: ['constructor'] }).noAnswer, true);
  assert.equal(reused.mock.callCount(), 0);

  const poisoned = JSON.parse(valid);
  poisoned.index.lines.memory = ['invented answer'];
  await writeFile(cache, JSON.stringify(poisoned));
  const repairing = new KnowledgeBase(directory, 'project-a');
  const derive = t.mock.method(repairing, 'derive');
  assert.deepEqual(repairing.search(query), expected);
  assert.equal(derive.mock.callCount(), 1);
  assert.equal(await readFile(cache, 'utf8'), valid);

  poisoned.digest = sha256(JSON.stringify(poisoned.index));
  await writeFile(cache, JSON.stringify(poisoned));
  repairing.rebuild(datasetId);
  assert.equal(derive.mock.callCount(), 2);
  assert.equal(await readFile(cache, 'utf8'), valid);
  assert.equal(repairing.snapshot(datasetId), before);

  poisoned.index.postings['e:51'] = 51;
  poisoned.digest = sha256(JSON.stringify(poisoned.index));
  await writeFile(cache, JSON.stringify(poisoned));
  assert.deepEqual(new KnowledgeBase(directory, 'project-a').search(query), expected);
  assert.equal(await readFile(cache, 'utf8'), valid);
});

test('unchanged searches reuse the derived index; versions, scope, withdrawal and explicit rebuild invalidate it', async t => {
  const directory=await fresh(t),kb=new KnowledgeBase(directory,'project-a');
  kb.register({datasetId:'d',sourceId:'a',path:'a.md',bytes:Buffer.from('alpha current\n'),topics:['one']});
  kb.register({datasetId:'d',sourceId:'b',path:'b.md',bytes:Buffer.from('beta private\n')});
  const derive=kb.derive.bind(kb);let builds=0;kb.derive=(sources)=>{builds++;return derive(sources);};
  assert.ok(kb.search({datasetId:'d',query:'alpha'}).hits.length);
  kb.search({datasetId:'d',query:'beta'});assert.equal(builds,1);
  assert.equal(kb.search({datasetId:'d',query:'beta',permittedSourceIds:['a']}).noAnswer,true);
  kb.search({datasetId:'d',query:'alpha',permittedSourceIds:['a']});assert.equal(builds,2);
  const writer=new KnowledgeBase(directory,'project-a');
  writer.register({datasetId:'d',sourceId:'a',path:'a.md',bytes:Buffer.from('gamma replacement\n'),topics:['two']});
  assert.equal(kb.search({datasetId:'d',query:'alpha',permittedSourceIds:['a']}).noAnswer,true);assert.equal(builds,3);
  assert.ok(kb.search({datasetId:'d',query:'gamma',topics:['two'],permittedSourceIds:['a']}).hits.length);
  writer.withdraw('d','a','owner withdrawal');
  assert.equal(kb.search({datasetId:'d',query:'gamma',permittedSourceIds:['a']}).noAnswer,true);assert.equal(builds,4);
  kb.rebuild('d',['a']);assert.equal(builds,5);
});

test('validates unsafe input on a healthy store, isolates projects, and fails closed on registry or blob corruption', async t => {
  const directory = await fresh(t);
  const first = new KnowledgeBase(directory, 'project-a');
  const bytes = Buffer.from('distinctive citation phrase\n');
  first.register({ datasetId: 'shared', sourceId: 's', path: 's.md', bytes });
  const hit = hitFor(first.search({ datasetId: 'shared', query: 'distinctive citation' }), 's');
  assert.equal(first.validateCitation(hit), true);

  const second = new KnowledgeBase(directory, 'project-b');
  assert.equal(second.list('shared').length, 0);
  const prototypeKb = new KnowledgeBase(directory, 'project-a');
  prototypeKb.register({ datasetId: 'constructor', sourceId: 'toString', path: 'safe.md', bytes: Buffer.from('safe\n') });
  assert.ok(prototypeKb.search({ datasetId: 'constructor', query: 'safe' }).hits.length);

  for (const bad of ['../escape', '/absolute', 'a/../../b']) {
    assert.throws(() => first.register({ datasetId: 'safe', sourceId: bad, path: 'safe.md', bytes: Buffer.from('x') }));
    assert.throws(() => first.register({ datasetId: bad, sourceId: 's', path: 'safe.md', bytes: Buffer.from('x') }));
  }
  assert.throws(() => first.register({ datasetId: 'safe', sourceId: 's', path: '../../outside', bytes: Buffer.from('x') }));

  const blob = path.join(directory, 'project-a', 'blobs', 'shared', 's', sha256(bytes));
  await writeFile(blob, Buffer.from('tampered source bytes\n'));
  assert.equal(first.validateCitation(hit), false);
  assert.throws(() => first.search({ datasetId: 'shared', query: 'distinctive citation' }));

  const registry = path.join(directory, 'project-a', 'registry.json');
  await writeFile(registry, '{broken');
  assert.throws(() => new KnowledgeBase(directory, 'project-a').list('shared'));
  await rm(registry);
  assert.throws(() => new KnowledgeBase(directory, 'project-a').list('shared'));
});
