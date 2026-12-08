import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const current=readFileSync('/app/test.js','utf8').replace(/\r\n/g,'\n');
const original=readFileSync('/verify/original-test.js','utf8').replace(/\r\n/g,'\n');
assert.ok(current===original || current===original.replace(/\bisAbsoluteUrl\b/g,'defaultIsAbsoluteUrl'),
  'Only rename the default-import identifier to defaultIsAbsoluteUrl; preserve all original assertions and imports.');
console.log('All upstream test assertions preserved.');
