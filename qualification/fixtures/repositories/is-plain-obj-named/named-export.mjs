import assert from 'node:assert/strict';
import vm from 'node:vm';
import defaultExport, {isPlainObject} from '/app/index.js';
assert.equal(isPlainObject,defaultExport,'Named export must be the same function as the default export');
for(const value of [{},Object.create(null),vm.runInNewContext('({})')]) assert.equal(isPlainObject(value),true);
for(const value of [null,[],new(class Example{})(),Object.create({x:1})]) assert.equal(isPlainObject(value),false);
console.log('Named export is identical to default; classification and cross-realm behavior preserved');
