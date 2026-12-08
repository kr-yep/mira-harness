import test from 'node:test';
import assert from 'node:assert/strict';
import {applyReplacements} from '../src/runtime/artifacts/exact-edits.ts';

const edit=(original,edits)=>applyReplacements(original,edits.map(([find,replace])=>({find,replace})),'notes.md');

test('edits use original positions, preserve CRLF/Unicode and leave unrelated bytes unchanged',()=>{
 const source='前言\r\nconst a = 1;\r\nconst b = 2;\r\n尾聲🙂\r\n';
 assert.equal(edit(source,[['const b = 2;','const b = 3;'],['const a = 1;','const a = 2;']]),source.replace('a = 1','a = 2').replace('b = 2','b = 3'));
 assert.equal(edit('abc def',[['abc','def'],['def','ghi']]),'def ghi');
});

test('a find text must occur exactly once; missing, repeated and overlapping matches do not guess a location',()=>{
 assert.throws(()=>edit('aaa',[['aa','x']]),/edit-find-not-unique: edit 1: the find text occurs more than once in notes.md/);
 assert.throws(()=>edit('one one',[['one','x']]),/edit-find-not-unique/);
 assert.throws(()=>edit('abcde',[['abc','x'],['cde','y']]),/edits-overlap/);
 assert.throws(()=>edit('a\r\nb',[['a\nb','x']]),/edit-find-not-found: edit 1: the find text does not occur in notes.md/);
});

test('deletion and anchored insertion are supported; empty find, no-op and excessive output are rejected',()=>{
 assert.equal(edit('a!b',[['!','']]),'ab');
 assert.equal(edit('ab',[['a','a+']]),'a+b');
 for(const edits of [[],[['','x']],[['a','\0']]])assert.throws(()=>edit('abc',edits),/invalid-edit/);
 assert.throws(()=>edit('abc',[['a','x'.repeat(1024*1024)]]),/file-too-large/);
});

test('no-op diagnostic names the edit without copying the file text',()=>{
 assert.throws(()=>edit('private source',[['private source','private source']]),error=>{
  assert.match(error.message,/edit-no-change: edit 1 for notes.md/);
  assert.ok(!error.message.includes('private source'));return true;
 });
});
