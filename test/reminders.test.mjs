import test from 'node:test';
import assert from 'node:assert/strict';
import {upcomingReminders} from '../src/runtime/main/reminders.ts';

// 2026-11-29 is a Sunday.
const now=new Date(2026,10,29,10,0).getTime(),at=(m,d)=>new Date(2026,m-1,d,9,0).getTime();
const said=(id,statement,extra={})=>({id,title:statement,statement,origin:'user-statement',capturedAt:now,topics:[],...extra});

test('a weekday the owner named becomes its coming day; an explicit date is that day',()=>{
  const r=upcomingReminders([said('meeting','週三下午有專題會議'),said('report','12 月 1 日要交報告')],now);
  assert.deepEqual(r.map(x=>[x.id,x.when,x.days]),[['report','後天（週二）',2],['meeting','12 月 2 日（週三）下午',3]]);
});

test('a one-off weekday that has passed is gone; only the owner\'s own 每週 makes it repeat',()=>{
  const old={capturedAt:at(11,20)};
  const r=upcomingReminders([said('exam','週三有考試',old),said('club','每週三晚上 7 點社團開會',old),
    {...said('guess','專題會議可能每週三固定舉行',old),origin:'assistant-inference'}],now);
  assert.deepEqual(r.map(x=>[x.id,x.when]),[['club','12 月 2 日（週三）晚上 7 點']]);
});

test('only schedule-like entries, within seven days, nearest first, at most three',()=>{
  const r=upcomingReminders([said('tea','喜歡週三喝紅茶'),said('far','12 月 20 日期末考試'),said('a','明年 12/3 開會'),
    said('b','11/30 門診'),said('c','週一上午開會'),said('d','週二截止',{topics:['deadline']}),said('e','12 月 4 日面試')],now);
  assert.deepEqual(r.map(x=>x.id),['b','c','d']);
  assert.ok(!r.some(x=>x.id==='tea'||x.id==='far'));
});

test('a date without a year rolls into the next year when this year\'s has passed',()=>{
  const late=new Date(2026,11,30,12,0).getTime();
  const r=upcomingReminders([{...said('exam','1 月 2 日考試'),capturedAt:late}],late);
  assert.deepEqual(r.map(x=>[x.date,x.days]),[['2027-01-02',3]]);
});

test('下週三 is that day in the week after the note was written (weeks start on Monday)',()=>{
  const monday=new Date(2026,10,30,9,0).getTime(),wed=new Date(2026,11,2,9,0).getTime();
  const note={...said('m','下週三下午三點有專題會議'),capturedAt:monday};
  // Read on this week's Wednesday, it is a week away, not today.
  assert.deepEqual(upcomingReminders([note],wed).map(x=>[x.when,x.days]),[['12 月 9 日（週三）下午 3 點',7]]);
  // Written on a Sunday, the next week starts the day after.
  assert.deepEqual(upcomingReminders([{...note,capturedAt:now}],now).map(x=>x.date),['2026-12-02']);
  // 下週 never repeats, even when the owner also says 每週.
  assert.deepEqual(upcomingReminders([{...note,capturedAt:monday}],new Date(2026,11,10,9).getTime()),[]);
});

test('review 2026-11-29: 上週, frequencies, the title and 明天 relative to when it was said',()=>{
  assert.deepEqual(upcomingReminders([said('past','上週三開會')],now),[]);
  assert.deepEqual(upcomingReminders([said('freq','報告一週一次，要繳交')],now),[]);
  // A title Mira wrote that says 每週 does not make the owner's one-off weekday repeat.
  const old={capturedAt:at(11,20)};
  assert.deepEqual(upcomingReminders([{...said('t','週三有考試',old),title:'每週三考試'}],now),[]);
  const friday=new Date(2026,10,27,20,0).getTime();
  assert.deepEqual(upcomingReminders([{...said('rel','明天下午開會'),capturedAt:friday}],now),[]);
  assert.deepEqual(upcomingReminders([{...said('rel','後天下午開會'),capturedAt:friday}],now).map(x=>x.when),['今天（週日）下午']);
  assert.deepEqual(upcomingReminders([said('daily','每天早上開會')],now),[]);
});

test('final review 2026-11-29: 回診 counts, 大後天 is three days, 上週 does not hide a later 下週',()=>{
  assert.deepEqual(upcomingReminders([said('clinic','週五回診')],now).map(x=>x.date),['2026-12-04']);
  assert.deepEqual(upcomingReminders([said('exam','大後天要考試')],now).map(x=>x.when),['12 月 2 日（週三）']);
  assert.deepEqual(upcomingReminders([said('mix','上週三開會的結論：下週五截止')],now).map(x=>x.date),['2026-12-04']);
});

test('something already done or called off is not a reminder; something still to finish is',()=>{
  // 2026-11-30 real run: 「報告我昨天寫完了」 was saved with Mira's title 「12/2 專題會議報告已寫完」.
  const r=upcomingReminders([{...said('done','報告我昨天寫完了'),title:'12/2 專題會議報告已寫完'},
    said('cancelled','週二的面試取消了'),said('moved','12/3 的考試改期'),said('todo','週二前要把報告寫完'),
    said('meeting','週三下午有專題會議')],now);
  assert.deepEqual(r.map(x=>x.id),['todo','meeting']);
});

test('each clause is judged alone: done or called-off parts drop out, a moved item keeps only its new day (ablation 2026-12-01)',()=>{
  const day=statement=>upcomingReminders([said('x',statement)],now)[0]?.date??null;
  for(const [statement,want] of [
    ['會議從 12/1 延期到 12/4','2026-12-04'],['週一的會議改到週五','2026-12-04'],['考試取消了，但 12/3 還是要交報告','2026-12-03'],
    ['週一的報告已經交了，週四還有考試','2026-12-03'],['原定 12/2 的面試取消了',null],['期中考改期了',null],
    ['12/2 英文課','2026-12-02'],['週五晚上跟同學聚餐','2026-12-04'],['我今天沒課',null],['我週二最不想上課',null]])
    assert.equal(day(statement),want,statement);
});
