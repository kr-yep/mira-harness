import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const text=readFileSync('/app/readme.md','utf8');
const patterns={'cross-realm':/cross.realm/i,'class-instances':/class instances/i};
assert.ok(patterns[process.argv[2]].test(text), 'README must explain '+process.argv[2]);
console.log('Required README topic present: '+process.argv[2]+' (literal diagnostic; content still needs review)');