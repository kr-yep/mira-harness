import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeTextUpload} from '../src/runtime/knowledge/input-file-format.ts';

const policy={maxBytes:256*1024,allowedExtensions:['.txt']};
const envelope=bytes=>({name:'source.txt',dataBase64:bytes.toString('base64')});
function outcome(fn){try{return {value:fn()};}catch(e){return {error:e.message};}}
function equivalent(bytes){
  const old=outcome(()=>decodeTextUpload(envelope(bytes),policy));
  const raw=outcome(()=>decodeTextUpload(envelope(bytes),policy,false));
  if(old.error)assert.deepEqual(raw,old);
  else {const {text,...metadata}=old.value;assert.deepEqual(raw.value,metadata);assert.ok(!Object.hasOwn(raw.value,'text'));}
}
test('byte-only upload keeps exact UTF-8 admission, metadata and error semantics',()=>{
  for(const text of ['', '\uFEFF甲乙\r\n😀\n', 'e\u0301', '\ud800', '\u0000'])equivalent(Buffer.from(text));
  for(const bytes of [[0xc0,0xaf],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80],[0xf0,0x9f,0x98],[0xef,0xbb,0xbf],[0xf0,0x9f,0x98,0x80]])equivalent(Buffer.from(bytes));
  for(let first=0;first<256;first++){
    equivalent(Buffer.from([first]));
    for(let second=0;second<256;second++)equivalent(Buffer.from([first,second]));
  }
  for(const value of [{name:'source.txt',dataBase64:'?'},{name:'source.pdf',dataBase64:''},{name:'source.txt',dataBase64:Buffer.alloc(policy.maxBytes+1).toString('base64')}])
    assert.deepEqual(outcome(()=>decodeTextUpload(value,policy,false)),outcome(()=>decodeTextUpload(value,policy)));
});

test('byte-only upload validates without materializing source text and owns its bytes',()=>{
  const bytes=Buffer.from('\uFEFF甲😀\r\n'.repeat(10000)),input=envelope(bytes);
  const decode=TextDecoder.prototype.decode;let calls=0;
  TextDecoder.prototype.decode=function(...args){calls++;return decode.apply(this,args);};
  try{
    const first=decodeTextUpload(input,policy,false);assert.equal(calls,0);assert.deepEqual(first.bytes,bytes);
    first.bytes.fill(0);assert.deepEqual(decodeTextUpload(input,policy,false).bytes,bytes);
    assert.equal(decodeTextUpload(input,policy).text,bytes.toString('utf8'));assert.equal(calls,1);
  }finally{TextDecoder.prototype.decode=decode;}
});
