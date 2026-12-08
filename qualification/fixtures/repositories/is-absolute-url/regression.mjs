import assert from 'node:assert/strict';
import isAbsoluteUrl from '/app/index.js';
for (const url of ['http://example.com','https://example.com','HtTpS://example.com','http:']) assert.equal(isAbsoluteUrl(url),true);
for (const url of ['javascript:alert(1)','ftp://example.com','ws://example.com','data:text/plain,hi']) {
  assert.equal(isAbsoluteUrl(url),false);
  assert.equal(isAbsoluteUrl(url,{httpOnly:false}),true);
}
for (const url of ['//example.com','/relative',' http://example.com',String.raw`C:\tmp\file`]) {
  assert.equal(isAbsoluteUrl(url),false);
  assert.equal(isAbsoluteUrl(url,{httpOnly:false}),false);
}
for (const value of [null,undefined,1,{},true]) assert.throws(()=>isAbsoluteUrl(value),TypeError);
console.log('Default and explicit protocol behavior preserved.');
