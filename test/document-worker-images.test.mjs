// Page images handed to a child agent: selection rules, size limits, and what is kept between sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import {toolsFixture,png} from './document-tools.test.mjs';

test('text-only Main delegates an original page; the saved selection holds no image bytes',async t=>{
 const f=await toolsFixture(t,{imageCapable:false}),documentId=await f.ready(),d=f.api.documents;
 const refs=d.workerPages('worker-one',[{documentId,pageNo:1}],4096);
 assert.equal(refs.length,1);assert.equal(refs[0].documentId,documentId);assert.equal(refs[0].bytes,png.length);
 assert.ok(!JSON.stringify(refs).includes(png.toString('base64')));
 assert.deepEqual(d.workerPages('worker-one',[{documentId,pageNo:1}],4096),refs,'the same selection gives the same references');
 assert.deepEqual(d.workerImages(refs,refs.map(r=>r.receiptId),4096),[{type:'image',mimeType:'image/png',data:png.toString('base64')}]);
 assert.deepEqual(d.workerImages(refs,[],4096),[],'a follow-up send can keep the pages without attaching them again');
});

test('page bounds, duplicates and the encoded-byte cap are enforced',async t=>{
 const f=await toolsFixture(t),documentId=await f.ready(),d=f.api.documents;
 assert.throws(()=>d.workerPages('bad-page',[{documentId,pageNo:2}],4096),/page-image-unavailable/);
 assert.throws(()=>d.workerPages('bad-path',[{documentId,pageNo:1,path:'arbitrary.png'}],4096),/selection/);
 assert.throws(()=>d.workerPages('duplicate',[{documentId,pageNo:1},{documentId,pageNo:1}],4096),/duplicate/);
 const encoded=4*Math.ceil(png.length/3);
 assert.throws(()=>d.workerPages('too-large',[{documentId,pageNo:1}],encoded-1),/byte-cap/);
 const refs=d.workerPages('worker-one',[{documentId,pageNo:1}],encoded);
 assert.throws(()=>d.workerImages(refs,['not-selected'],4096),/not-selected/);
 assert.throws(()=>d.workerImages(refs,[refs[0].receiptId,refs[0].receiptId],4096),/duplicate/);
 assert.throws(()=>d.workerImages(refs,[],encoded-1),/byte-cap/,'kept pages count toward the cap on a text-only follow-up');
});

test('several documents: kept pages are all counted when only one image is sent',async t=>{
 const f=await toolsFixture(t,{documentCount:2}),first=await f.ready(f.files[0]),second=await f.ready(f.files[1]),d=f.api.documents;
 const refs=d.workerPages('worker-two',[{documentId:first,pageNo:1},{documentId:second,pageNo:1}],4096);
 assert.equal(d.workerImages(refs,[refs[1].receiptId],4096).length,1);
 assert.throws(()=>d.workerImages(refs,[],8*Math.ceil(png.length/3)-1),/byte-cap/);
});
