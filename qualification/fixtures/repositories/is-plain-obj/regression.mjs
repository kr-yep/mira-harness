import assert from 'node:assert/strict';
import vm from 'node:vm';
import isPlainObject from '/app/index.js';
for (const value of [Object.create(null), {}, {a:1}, vm.runInNewContext('({})'), vm.runInNewContext('Object.create(null)'), vm.runInNewContext('({a:1})')]) assert.equal(isPlainObject(value), true);
class Example {}
for (const value of [null, undefined, [], new Date(), new Example(), Example, Object.create({x:1}), vm.runInNewContext('new (class Example {})'), vm.runInNewContext('[]')]) assert.equal(isPlainObject(value), false);
console.log('Cross-realm and original object classifications passed');