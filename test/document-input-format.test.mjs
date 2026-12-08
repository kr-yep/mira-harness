import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {decodePdfUpload,validateDocumentInputPolicy} from '../src/runtime/documents/document-input-format.ts';
import {decodeTextUpload} from '../src/runtime/knowledge/input-file-format.ts';

const policy={maxBytes:8*1024*1024};
const envelope=(bytes,name='來源.PDF',mediaType='application/pdf')=>({name,dataBase64:bytes.toString('base64'),mediaType});
test('binary upload preserves NUL/non-UTF8 bytes, ignores MIME authority and only sniffs a header',()=>{
 const bytes=Buffer.concat([Buffer.from('%PDF-1.7\r\n'),Buffer.from([0,255,128,1])]);
 for(const mediaType of ['application/pdf','text/plain']){
  const value=decodePdfUpload(envelope(bytes,'圖文.PDF',mediaType),policy);
  assert.deepEqual(value.bytes,bytes);assert.equal(value.format,'.pdf');assert.equal(value.name,'圖文.PDF');
  assert.equal(value.hash,createHash('sha256').update(bytes).digest('hex'));assert.equal(value.observedMediaType,mediaType);
  assert.equal(value.validation,'header-only');assert.equal('text' in value,false);
 }
 assert.throws(()=>decodeTextUpload(envelope(bytes,'source.txt'),{maxBytes:100,allowedExtensions:['.txt']}),/not-utf8/);
});
test('PDF extension and media type alone cannot disguise other bytes; header does not certify parsing',()=>{
 for(const bytes of [Buffer.alloc(0),Buffer.from('hello'),Buffer.from('%PDF-1.8\n'),Buffer.from('%PDF-2.0junk')])
  assert.throws(()=>decodePdfUpload(envelope(bytes),policy),/not-pdf-header/);
 assert.throws(()=>decodePdfUpload(envelope(Buffer.from('%PDF-1.7\n'),'source.txt'),policy),/unsupported/);
 const truncated=decodePdfUpload(envelope(Buffer.from('%PDF-2.0\n')),policy);
 assert.equal(truncated.validation,'header-only'); // deliberately not a parser acceptance
});
test('bounded sniff, payload cap and strict canonical base64; no Unicode or text recoding',()=>{
 const bytes=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.alloc(5*1024*1024,255)]);
 assert.equal(decodePdfUpload(envelope(bytes),policy).bytes.length,bytes.length);
 assert.throws(()=>decodePdfUpload(envelope(bytes),{maxBytes:4*1024*1024}),/too-large/);
 assert.throws(()=>decodePdfUpload({name:'ok.pdf',dataBase64:'JVBERi0xLjcK\n'},policy),/base64/);
 assert.throws(()=>decodePdfUpload(envelope(Buffer.concat([Buffer.alloc(1024,32),Buffer.from('%PDF-1.7\n')])),policy),/not-pdf-header/);
});
test('reject policy/envelope accessors and unknown keys without executing them',()=>{
 let reads=0;const getter={get maxBytes(){reads++;return 100;}};
 for(const value of [undefined,{},getter,{maxBytes:0},{maxBytes:Infinity},{maxBytes:100,extra:true},Object.create({maxBytes:100})])
  assert.throws(()=>validateDocumentInputPolicy(value),/invalid-document-input-policy/);
 const input={name:'ok.pdf',get dataBase64(){reads++;return '';}};
 assert.throws(()=>decodePdfUpload(input,policy),/envelope/);assert.equal(reads,0);
 assert.throws(()=>decodePdfUpload({...envelope(Buffer.from('%PDF-1.7\n')),path:'arbitrary'},policy),/envelope/);
 assert.throws(()=>decodePdfUpload(envelope(Buffer.from('%PDF-1.7\n'),'bad\u0085.pdf'),policy),/name/);
});
