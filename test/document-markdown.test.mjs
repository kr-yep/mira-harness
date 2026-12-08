// Engineering integration only: real admission/receipts, injected CPU converter fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {toolsFixture,png} from './document-tools.test.mjs';

test('text-only Main reads actual Docling Markdown and delegates that exact text through files',async t=>{
 const f=await toolsFixture(t,{imageCapable:false}),documentId=await f.ready();
 const result=await f.api.call('read_document_markdown',{documentId}),value=JSON.parse(result.output[0].text);
 assert.equal(value.markdown,'unverified extraction\nsecond line');
 assert.deepEqual(value.originalPages,[1]);assert.equal(value.markdownPath,'documents/'+documentId+'.md');
 assert.ok(result.output.every(block=>block.type==='text'));assert.ok(!JSON.stringify(result).includes(png.toString('base64')));
 const source=f.api.documents.workerSource(value.markdownPath,'delegate-1');
 assert.equal(source.content,value.markdown);assert.equal(source.path,value.markdownPath);
 assert.equal(source.beforeHash,createHash('sha256').update(source.content).digest('hex'));
 assert.deepEqual(f.api.documents.workerSource(value.markdownPath,'delegate-1'),source);
 assert.equal(f.api.documents.workerSource('ordinary/source.md','delegate-1'),undefined);
});

test('Markdown reader preserves response bounds and rejects unrelated or stale documents',async t=>{
 const f=await toolsFixture(t),documentId=await f.ready(),path='documents/'+documentId+'.md',old=f.api.documents;
 const end=JSON.parse((await f.api.call('read_document_markdown',{documentId,offset:2,limit:1})).output[0].text);
 assert.equal(end.markdown,'');assert.equal(end.nextOffset,null);assert.equal(end.totalLines,2);
 assert.throws(()=>old.workerSource('documents/document-'+'0'.repeat(64)+'.md','worker'),/document/);
 old.workerSource(path,'first');
});
