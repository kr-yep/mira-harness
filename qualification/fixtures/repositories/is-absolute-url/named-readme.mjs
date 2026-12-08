import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import isAbsoluteUrl from '/app/index.js';
const text=readFileSync('/app/readme.md','utf8');
assert.match(text,/same function/i);
assert.match(text,/import\s+\{\s*isAbsoluteUrl\s*\}\s+from\s+['"]is-absolute-url['"]/);
assert.match(text,/import isAbsoluteUrl from ['"]is-absolute-url['"]/);
let examples=0;
for(const block of text.matchAll(/```(?:js|javascript)\r?\n([\s\S]*?)```/g)) {
 const source=block[1].replace(/^import .*;\r?\n/gm,'');
 for(const line of source.matchAll(/(isAbsoluteUrl\([^\n]+\));\r?\n\/\/=> (true|false)/g)) {
  assert.equal(vm.runInNewContext(line[1],{isAbsoluteUrl},{timeout:1000}),line[2]==='true');examples++;
 }
}
assert.ok(examples>=6,'Keep existing examples and include an executable named-import example.');
console.log('README examples and same-function explanation passed.');
