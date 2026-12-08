import {appendFileSync,existsSync,mkdirSync,openSync,fstatSync,readSync,closeSync,writeFileSync} from 'node:fs';
import {StringDecoder} from 'node:string_decoder';
import {join} from 'node:path';

const LIMIT=32*1024*1024;
const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,120}$/.test(id);
export function advisorEventJournal(directory,requestId,onEvent) {
  if(!validId(requestId))throw Error('invalid-advisor-request-id');
  const folder=join(directory,'events'),path=join(folder,requestId+'.jsonl');
  let opened=false,sequence=0,bytes=0;
  return event=>{
    const record={...event,requestId,sequence:++sequence,observedAt:new Date().toISOString()};
    const line=JSON.stringify(record)+'\n';
    if(!opened){mkdirSync(folder,{recursive:true});writeFileSync(path,'',{flag:'wx',mode:0o600});opened=true;}
    if(bytes+Buffer.byteLength(line)>LIMIT)throw Error('advisor-event-log-limit');
    appendFileSync(path,line);bytes+=Buffer.byteLength(line);
    onEvent?.(record);
  };
}

/** Local cursor read only: never starts/authenticates/retries a CLI. */
export function readAdvisorEvents(directory,requestId,after=0) {
  if(!validId(requestId)||!Number.isSafeInteger(after)||after<0)throw Error('invalid-advisor-event-cursor');
  const path=join(directory,'events',requestId+'.jsonl');
  if(!existsSync(path))return {requestId,path,events:[],nextCursor:after,hasMore:false,missing:true};
  const fd=openSync(path,'r');
  try {
    // This poll owns the opened file's observed byte boundary. Concurrent appends
    // beyond it belong to the next poll; never advance a cursor over unseen data.
    const length=fstatSync(fd).size;if(length>LIMIT)throw Error('advisor-event-log-limit');
    const buffer=Buffer.allocUnsafe(Math.min(64*1024,length||1)),decoder=new StringDecoder('utf8');
    const events=[],fragments=[];let used=0,hasMore=false,nextCursor=after,last=0,position=0,lastByte;
    while(position<length&&!hasMore){
      const read=readSync(fd,buffer,0,Math.min(buffer.length,length-position),position);
      if(!read)throw Error('advisor-event-log-changed');
      position+=read;lastByte=buffer[read-1];
      const text=decoder.write(buffer.subarray(0,read));let start=0,end;
      while((end=text.indexOf('\n',start))!==-1){
        fragments.push(text.slice(start,end));
        const line=fragments.length===1?fragments[0]:fragments.join('');fragments.length=0;
        const record=JSON.parse(line);start=end+1;
        if(record.requestId!==requestId||!Number.isSafeInteger(record.sequence)||record.sequence<=last)
          throw Error('advisor-event-log-invalid');
        last=record.sequence;if(record.sequence<=after)continue;
        const bytes=Buffer.byteLength(line);
        if(events.length>=64||used+bytes>256*1024){hasMore=true;break;}
        events.push(record);used+=bytes;nextCursor=record.sequence;
      }
      if(!hasMore&&start<text.length)fragments.push(text.slice(start));
    }
    // A paged prefix cannot infer whether the observed file ends in a partial
    // write. Read only its final byte, using the same descriptor and boundary.
    if(position<length){
      if(readSync(fd,buffer,0,1,length-1)!==1)throw Error('advisor-event-log-changed');
      lastByte=buffer[0];
    }
    return {requestId,path,events,nextCursor,hasMore,missing:false,incompleteTail:lastByte!==10};
  }finally{closeSync(fd);}
}

/** Stream telemetry is evidence, not acceptance. Only one final terminal result may validate. */
export function finalClaudeStreamResult(stdout) {
  let result=null,terminal=false;
  for(const line of stdout.split(/\r?\n/)){
    if(!line.trim())continue;
    let event;try{event=JSON.parse(line);}catch{return null;}
    if(!event||typeof event!=='object'||Array.isArray(event)||terminal)return null;
    if(event.type==='result'){result=event;terminal=true;}
  }
  return result?JSON.stringify(result):null;
}
