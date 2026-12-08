import test from 'node:test';
import assert from 'node:assert/strict';
import {historyRedaction} from '../src/runtime/context/history-redaction.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
const input={revision:1,requestId:'one',message:'Keep keyboard access. Use French for replies. Do not upload files.'};
const namespace='main:test:';
const source={kind:'user-message',ref:namespace+'input:conversation:work:1:one',hash:digest(input.message),quote:'Use French'};

test('retirement keeps exact unaffected units with explicit gaps and strips repeated quotes',()=>{
 const repeated={revision:1,requestId:'two',message:'Use French for replies. Keep it local.'};
 const redact=historyRedaction([input,repeated],[source],'work',namespace);
 const result=redact(input);assert.match(result.message,/Keep keyboard access/);assert.match(result.message,/Do not upload files/);
 assert.ok(!result.message.includes('French'));assert.ok(!result.message.includes('for replies'));
 assert.equal(result.sourceHash,digest(input.message));assert.equal(result.omittedRanges.length,1);
 assert.equal(result.additionalContextOmitted,true);
 assert.ok(!redact(repeated).message.includes('French'));assert.match(redact(repeated).message,/Keep it local/);
});

test('a partial quote removes its whole unit instead of detaching a negation or exception',()=>{
 const constrained={...input,message:'Do not use French unless requested; preserve keyboard access.'};
 const redact=historyRedaction([constrained],[{...source,hash:digest(constrained.message),quote:'French'}],'work',namespace);
 const result=redact(constrained);assert.ok(!result.message.includes('Do not'));assert.ok(!result.message.includes('unless'));
 assert.equal(result.additionalContextOmitted,true);
 assert.match(result.message,/preserve keyboard access/);
});

test('unverifiable scope, source type, hash, and quote refuse selective reconstruction',()=>{
 for(const change of [{kind:'source-excerpt'},{ref:'main:other:input:conversation:work:1:one'},{hash:digest('different')},{quote:'not present'}])
   assert.equal(historyRedaction([input],[{...source,...change}],'work',namespace),undefined);
});
