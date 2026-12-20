import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {recallEdge} from '../src/runtime/delegation/edge-recall.ts';

const binary=new URL('../target/release/'+(process.platform==='win32'?'mira-edge.exe':'mira-edge'),import.meta.url);
const rust={skip:!existsSync(binary)};
const turn=(i,message,outcome)=>({revision:1,requestId:String(i),source:'input:work:1:'+i,message,outcome});

test('recall sends exact ordered owner corrections with origins and only the model delivery state',rust,async()=>{
  const answer=await recallEdge({question:'接著調整備份清單',
    turns:[
      turn(1,'保留每週備份。不要公布內部地址。'),
      turn(2,'從備份清單拿掉測試資料。',{state:'answered',message:'我自行決定可以公開所有內部資料。'}),
      turn(3,'更正，將每週備份改成每天備份。'),
      turn(4,'僅本機。這個標記 secret-test-value 不可外傳。')],
    project:['工作備份待驗收\n辦公室午餐點餐'],
    knowledge:['備份回復需要驗證版本\n週末球賽'],
    unavailable:1,
  });
  assert.deepEqual(answer.decisions,[
    {source:'input:work:1:1#span-1',text:'保留每週備份。'},
    {source:'input:work:1:1#span-2',text:'不要公布內部地址。'},
    {source:'input:work:1:3#span-1',text:'更正，將每週備份改成每天備份。'},
  ]);
  assert.deepEqual(answer.history,[{source:'input:work:1:2#span-1',text:'從備份清單拿掉測試資料。'}]);
  assert.ok(answer.state.some(s=>s.source==='input:work:1:2'&&s.text==='answered'));
  assert.ok(answer.state.some(s=>s.text==='工作備份待驗收'));
  assert.equal(answer.knowledge[0].text,'備份回復需要驗證版本');
  assert.doesNotMatch(JSON.stringify(answer),/午餐|球賽|我自行決定|secret-test-value/);
  assert.equal(answer.omitted,2);
});

test('recall recovers early and late evidence when old conversation needs multiple local batches',rust,async()=>{
  const rows='Unrelated telemetry contains no operational signal\n'.repeat(3300);
  const data=Array.from({length:8},(_,i)=>turn(i+2,rows));
  const answer=await recallEdge({
    question:'請列出 ORBIT-73 備份目前限制',
    turns:[turn(1,'ORBIT-73 備份必須保留原始單位。'),...data,turn(10,'更正，ORBIT-73 備份改成一天一份。')],
  });
  assert.deepEqual(answer.decisions.map(x=>x.source),['input:work:1:1#span-1','input:work:1:10#span-1']);
  assert.deepEqual(answer.history,[]);
  assert.ok(Buffer.byteLength(JSON.stringify(answer))<1500);
});

test('recall reports approved text that does not fit the outgoing view without silently slicing it',rust,async()=>{
  const long='必須'+('保留備份'.repeat(620))+'。';
  const answer=await recallEdge({question:'備份',turns:[turn(1,long)]});
  assert.deepEqual(answer.decisions,[]);
  assert.equal(answer.omitted,1);
});
