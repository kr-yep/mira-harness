/** Upcoming reminders for the welcome page (owner 2026-11-28: 歡迎頁顯示接下來的提醒).
 *
 * Mira cannot contact the owner at a set time, so the persona says reminders show on the home page the next time it is
 * opened. This reads active personal memory entries and keeps those that name a date or a weekday and look like a
 * schedule item. Only what the entry itself says counts:
 * - an explicit date (12 月 2 日, 12/2, 2026-12-02) is that day; the nearest one not in the past is used;
 * - a weekday alone (週三下午) is the first such day on or after the day it was recorded, unless the owner's own words
 *   say it repeats (每週, 每個禮拜), in which case it is the next such day;
 * - only items from today up to 7 days ahead are shown, nearest first, at most 3.
 * Mira's own inferences (assistant-inference) never make an item repeat. */
export type ReminderSource={id:string;title:string;statement:string;topics?:readonly string[];origin?:string;capturedAt?:number;kind?:string};
export type Reminder={id:string;title:string;when:string;days:number;date:string};

const DAY=86_400_000,HORIZON=7,LIMIT=3;
const WEEKDAY:Record<string,number>={日:0,天:0,一:1,二:2,三:3,四:4,五:5,六:6};
const WEEKDAY_NAME=['日','一','二','三','四','五','六'];
const SCHEDULE_TOPICS=/^(schedule|meeting|deadline|reminder|event|appointment|exam|行程|會議|截止|提醒|考試|約)$/i;
// 課 counts as a class (羽球課, 英文課), not 上課/沒課/翹課, which describe a habit or a free day (ablation 2026-12-01).
const SCHEDULE_WORDS=/會議|開會|截止|考試|期中|期末|報告|繳交|面試|約了|約好|門診|回診|複診|看醫生|看牙|提醒|聚餐|聚會|(?<![上沒翹停下有無補選退])課(?![本業表])|deadline|meeting/i;
const DONE=/(?:已經?|都)(?:寫|做|弄|交|考|開|看|改)(?:完|好)|(?:寫|做|弄|交|考|開|看|改)(?:完|好)了|已(?:經)?(?:完成|結束|取消|交出|繳交)|已經?(?:交|繳|考)(?:了|過)|(?:完成|結束|取消)了|改期|延期|延後|順延|原本|原定|本來/;
// 「延期到 12 月 7 日」 moves the item; only the new date or weekday counts.
const MOVED=/(?:延期|改期|延後|順延|改)\s*(?:到|至)/;
const DATE_OR_WEEKDAY=/\d{4}\s*[-/年.]\s*\d{1,2}\s*[-/月.]\s*\d{1,2}\s*[日號]?|\d{1,2}\s*(?:月\s*\d{1,2}\s*[日號]|\/\s*\d{1,2})|(?:週|周|星期|禮拜)\s*[日天一二三四五六]|大?[後后]天|明天|今天/g;
/** Judge each clause on its own: 「報告我昨天寫完了，12/2 的會議照開」 is a done report and a meeting still ahead.
 * A done or called-off clause is dropped; a moved clause keeps its subject and the new date. */
function liveText(text:string){
  return text.split(/[，,。；;！!？?\n]+/).flatMap(clause=>{
    const moved=clause.match(MOVED);
    if(moved)return [clause.slice(0,moved.index).replace(DATE_OR_WEEKDAY,' ')+' '+clause.slice(moved.index!+moved[0].length)];
    return DONE.test(clause)?[]:[clause];
  }).filter(c=>c.trim()).join('，');
}
const PART=/(早上|上午|中午|下午|傍晚|晚上|半夜|凌晨)(?:\s*(\d{1,2}|十[一二]?|[一二兩三四五六七八九])\s*[點:：時](?:\s*(\d{1,2})\s*分?|半)?)?/;
const HOUR_WORD:Record<string,number>={一:1,二:2,兩:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10,十一:11,十二:12};
const hour=(h:string)=>/^\d/.test(h)?String(+h):String(HOUR_WORD[h]??h);

/** Local midnight of the day holding t. */
const dayStart=(t:number)=>{const d=new Date(t);d.setHours(0,0,0,0);return d.getTime();};
const between=(from:number,to:number)=>Math.round((dayStart(to)-dayStart(from))/DAY);

function explicitDates(text:string,now:number):number[]{
  const year=new Date(now).getFullYear(),found:number[]=[];
  const push=(y:number,m:number,d:number)=>{if(m<1||m>12||d<1||d>31)return;const t=new Date(y,m-1,d).getTime();
    if(new Date(t).getDate()===d)found.push(t);};
  for(const m of text.matchAll(/(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})\s*[日號]?/g))push(+m[1]!,+m[2]!,+m[3]!);
  const rest=text.replace(/(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})\s*[日號]?/g,' ');
  for(const m of rest.matchAll(/(?<![\d/])(\d{1,2})\s*(?:月\s*(\d{1,2})\s*[日號]|\/\s*(\d{1,2})(?![\d/]))/g)){
    const month=+m[1]!,date=+(m[2]??m[3])!;
    // No year: the coming occurrence (a December note read in January means next December only if it is still ahead).
    const thisYear=new Date(year,month-1,date).getTime();
    push(thisYear>=dayStart(now)?year:year+1,month,date);
  }
  return found;
}

export function upcomingReminders(records:readonly ReminderSource[],now:number):Reminder[]{
  const today=dayStart(now),out:Reminder[]=[];
  for(const r of records){
    // Something already done or called off is not coming up. In the 2026-11-30 run 「報告我昨天寫完了」 was saved as
    // 「12/2 專題會議報告已寫完」 and showed as a second meeting reminder. 「要寫完」 without 了 or 已 is still ahead.
    const statement=liveText(r.statement),text=`${liveText(r.title)}\n${statement}`;
    if(!statement)continue;
    const scheduled=(r.topics??[]).some(t=>SCHEDULE_TOPICS.test(t))||SCHEDULE_WORDS.test(text);
    if(!scheduled)continue;
    let target:number|undefined;
    const dates=explicitDates(text,now).filter(t=>t>=today).sort((a,b)=>a-b);
    if(dates.length)target=dates[0];
    else{
      // (?![次遍]): 「一週一次」 is a frequency, not Monday (review 2026-11-29); 回 is not excluded (週五回診).
      // 上週X is in the past: the first weekday that is not 上週 counts (「上週三開會的結論：下週五截止」).
      const w=[...text.matchAll(/([上下](?:個)?)?(?:週|周|星期|禮拜)\s*([日天一二三四五六])(?![次遍])/g)].find(m=>!m[1]?.startsWith('上'));
      const rel=r.capturedAt?statement.match(/(?<![每昨前])(大後天|大后天|今天|明天|後天|后天)/):null;
      if(w){
        // Repetition is judged from the owner's own words only, never from the title Mira wrote.
        const want=WEEKDAY[w[2]!]!,repeats=!w[1]&&r.origin==='user-statement'&&/每(?:個)?(?:週|周|星期|禮拜)/.test(r.statement);
        const from=repeats||!r.capturedAt?today:dayStart(r.capturedAt);
        // 下週三: that day in the calendar week (Monday first) after the one the note was written in (review 2026-11-29).
        const monday=from-((new Date(from).getDay()+6)%7)*DAY;
        const next=w[1]?monday+7*DAY+((want+6)%7)*DAY:from+((want-new Date(from).getDay()+7)%7)*DAY;
        // A one-off weekday that has passed is over; a repeating one rolls to the next week.
        target=next>=today?next:repeats?next+7*DAY:undefined;
      }
      // 明天 / 後天 count from the day the note was written, not from today.
      else if(rel)target=dayStart(r.capturedAt!)+({今天:0,明天:1,後天:2,后天:2,大後天:3,大后天:3}[rel[1] as '今天'])*DAY;
    }
    if(target===undefined)continue;
    const days=between(now,target);if(days<0||days>HORIZON)continue;
    const d=new Date(target),part=text.match(PART);
    const time=part?part[1]+(part[2]?` ${hour(part[2])} 點${part[3]?` ${part[3]} 分`:/半/.test(part[0])?'半':''}`:''):'';
    const when=`${days===0?'今天':days===1?'明天':days===2?'後天':`${d.getMonth()+1} 月 ${d.getDate()} 日`}（週${WEEKDAY_NAME[d.getDay()]}）${time}`;
    out.push({id:r.id,title:r.title,when,days,date:`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`});
  }
  return out.sort((a,b)=>a.days-b.days).slice(0,LIMIT);
}
