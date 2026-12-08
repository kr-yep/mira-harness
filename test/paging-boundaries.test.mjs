import test from 'node:test';import assert from 'node:assert/strict';
import {workingNotes} from '../src/runtime/context/work-notes.ts';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';

test('history pages preserve Unicode codepoint offsets, full counts and guarded receipts',async()=>{
 for(const text of ['a','﻿甲😀\r\n\ud800x\udc00','😀文字\n'.repeat(1000)]){
  const points=[...text],receipts=[];let guarded=0;
  const turn={source:'input',origin:'user',revision:1,requestId:'request',message:text,outcome:{state:'answered',message:text}};
  const notes=workingNotes({journal:{fixed:(...v)=>receipts.push(v)},binding:{workId:'work',revision:1},guard:()=>{guarded++;},
   view:()=>({turns:[turn],status:{excludedRevisions:[],redactedTurns:0}}),currentSource:()=>turn.source});
  const read=notes.extension.tools.find(t=>t.name==='read_work_turn');
  for(const kind of ['user','assistant'])for(const offset of [...new Set([0,1,points.length-1])].filter(n=>n<points.length))for(const length of [1,2,7,2000]){
   const result=JSON.parse((await read.execute({source:'input',kind,offset,length})).output[0].text);
   assert.equal(result.text,points.slice(offset,offset+length).join(''));
   assert.equal(result.totalCharacters,points.length);assert.equal(result.nextOffset,offset+length<points.length?offset+length:null);
   assert.equal(receipts.at(-1)[1].offset,offset);assert.equal(receipts.at(-1)[1].length,length);
  }
  assert.equal(guarded,receipts.length);await assert.rejects(read.execute({source:'input',offset:points.length,length:1}),/work-history-offset-out-of-range/);
 }
});

test('workspace pages preserve empty/trailing lines, CRLF and per-call observation',t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-paging-')),root=join(dir,'project');mkdirSync(root);
 const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('work');
 const journal=new MainJournal(join(dir,'main.sqlite'),{id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:2});
 t.after(()=>{journal.close();authority.close();rmSync(dir,{recursive:true,force:true});});
 writeFileSync(join(root,'file.txt'),'seed');
 const files=new WorkspaceFiles(authority,journal,{workId:'work',revision:1},{root,files:['file.txt'],writablePaths:['file.txt'],execution:'trusted-local',
  checks:[{id:'local',description:'local',executable:process.execPath,args:[],timeoutMs:1000}]},join(dir,'state'));
 let guarded=0;const assertCurrent=authority.assertCurrent.bind(authority);authority.assertCurrent=(...v)=>{guarded++;return assertCurrent(...v);};
 for(const content of [null,'','a','a\n','\n\n','甲\r\n😀\nlast','x\n'.repeat(10000)]){
  const target=join(root,'file.txt');rmSync(target,{force:true});if(content!==null)writeFileSync(target,content);
  const lines=content?.split('\n')??[];let reads=0;guarded=0;
  for(const startLine of [1,2,Math.max(1,lines.length),lines.length+1])for(const maxLines of [1,7,200]){
   const entry=files.readFiles(['file.txt'],startLine,maxLines).files[0];reads++;
   if(content===null){assert.equal(entry.missing,true);continue;}
   assert.equal(entry.totalLines,lines.length);
   if(startLine>lines.length){assert.equal(entry.text,'');assert.match(entry.note,/past the end/);continue;}
   assert.equal(entry.text,lines.slice(startLine-1,startLine-1+maxLines).join('\n'));
   assert.equal(entry.nextStartLine,startLine+maxLines<=lines.length?startLine+maxLines:undefined);
  }
  assert.equal(guarded,reads);assert.equal(reads,12);
 }
});
