import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const original="import {expectAssignable} from 'tsd';\nimport isPlainObject from './index.js';\n\nconst foo = 'foo';\n\nif (isPlainObject(foo)) {\n\texpectAssignable<Record<string, unknown>>(foo);\n\texpectAssignable<Record<number, unknown>>(foo);\n\texpectAssignable<Record<symbol, unknown>>(foo);\n\texpectAssignable<Record<string | symbol, unknown>>(foo);\n}\n";
assert.equal(readFileSync('/app/index.test-d.ts','utf8'),original.replace(/\bisPlainObject\b/g,'isPlainObj'),'Only the approved local default-import binding may change; all type assertions remain exact');
console.log('All original default-export type assertions preserved; only the local identifier changed');
