import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const text=readFileSync('/app/readme.md','utf8');
assert.match(text,/import\s*\{\s*isPlainObject\s*\}\s*from\s*['"]is-plain-obj['"]/);
assert.match(text,/import\s+isPlainObject\s+from\s*['"]is-plain-obj['"]/);
if(process.argv[2]==='identity') assert.match(text,/(same function|identical)/i);
console.log('Named and original default import examples are present'+(process.argv[2]==='identity'?' with identity statement':''));
