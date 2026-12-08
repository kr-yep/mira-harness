import type {MemorySource} from './context-memory.ts';
import {digest} from '../main/main-journal.ts';

type Input={revision:number;requestId:string;message:string};
export type HistorySourceResolver=(source:MemorySource)=>{message:string}|undefined;
export type HistoryRange={start:number;end:number};
type Range=HistoryRange;
export const RETIRED_SOURCE_MARKER='[Retired source unit omitted; do not infer its contents.]';
/** Structural units only, not a proof that conditions cannot span sentences. */
export function historyUnits(text:string):Range[]{
  const units:Range[]=[];let start=0;
  for(const match of text.matchAll(/(?:[。！？；\r\n]+|[.!?;]+(?=\s|$))[ \t]*/g)){
    const end=match.index+match[0].length;units.push({start,end});start=end;
  }
  if(start<text.length)units.push({start,end:text.length});return units;
}
/** Source-bound removal, not a semantic summary or complete erasure of all possible paraphrases.
 * Keep whole textual units and explicit gaps; never join fragments into a new instruction.
 */
// Personal memory stores quotes with phone numbers, e-mail and IP addresses masked (〔電話〕…); each mask stands for
// the original span, so a masked quote still locates its words (review 2026-11-29: masked quotes dropped the revision).
const MASK_TOKEN=/〔[^〔〕\n]{1,12}〕/u;
function quoteSpans(text:string,quote:string):Range[]{
  const spans:Range[]=[];
  if(!MASK_TOKEN.test(quote)){let at=text.indexOf(quote);
    while(at!==-1){spans.push({start:at,end:at+quote.length});at=text.indexOf(quote,at+Math.max(1,quote.length));}return spans;}
  const escape=(p:string)=>p.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const pieces=quote.split(new RegExp(MASK_TOKEN.source,'gu')),masks=[...quote.matchAll(new RegExp(MASK_TOKEN.source,'gu'))].map(m=>m[0]);
  if(!pieces.some(Boolean))return spans;
  // Each mask matches only the shape it stands for, so 「〔電話〕是我的新號碼」 cannot match 「這本書是我的新號碼本」
  // (final review 2026-11-29). Greedy, so a mask at the end of the quote covers the whole value; a value the pattern
  // cannot cover leaves residue, which the caller reports. Other masks fall back to one run without spaces or punctuation.
  const shape=(mask:string)=>mask==='〔電話〕'?'\\+?\\d[\\d\\- ()]{5,}\\d':mask==='〔電子郵件〕'?'[^\\s@，。；！？、,;!?]{1,64}@[^\\s@，。；！？、,;!?]{1,255}':
    mask==='〔IP 位址〕'?'\\d{1,3}(?:\\.\\d{1,3}){3}':'[^\\s，。；！？、,;!?]{1,120}';
  const pattern=pieces.map((p,i)=>escape(p)+(i<masks.length?shape(masks[i]!):'')).join('');
  for(const m of text.matchAll(new RegExp(pattern,'gu')))if(m[0])spans.push({start:m.index!,end:m.index!+m[0].length});
  return spans;
}
export function historyRedaction(inputs:Input[],sources:MemorySource[],workId:string,namespace:string,resolveSource?:HistorySourceResolver){
  const inputKey=(input:Input)=>'input:conversation:'+workId+':'+input.revision+':'+input.requestId;
  const indexed=new Map(inputs.map(input=>[namespace+inputKey(input),input]));
  for(const source of sources){
    // Foreign source text is host-resolved only to validate a deletion quote; never import it.
    const input=indexed.get(source.ref)??resolveSource?.(source);
    if(source.kind!=='user-message'||!input||source.hash!==digest(input.message)||!source.quote||!quoteSpans(input.message,source.quote).length)return undefined;
  }
  const quotes=[...new Set(sources.map(source=>source.quote))];
  return (input:Input)=>{
    const text=input.message,ranges:Range[]=[],quotedRanges:Range[]=[];
    // Do not stitch fragments inside one unit. Dependencies across units remain unknown.
    const units=historyUnits(text);
    for(const quote of quotes)for(const {start:at,end} of quoteSpans(text,quote)){
      quotedRanges.push({start:at,end});
      for(const unit of units)if(unit.start<end&&unit.end>at)ranges.push(unit);
    }
    const omittedRanges=[...new Map(ranges.map(range=>[range.start,range])).values()].sort((a,b)=>a.start-b.start);
    if(!omittedRanges.length)return {message:text,omittedRanges,residueRanges:[] as Range[],additionalContextOmitted:false,sourceHash:digest(text),
      retainedRanges:[{start:0,end:text.length,projectedStart:0,projectedEnd:text.length}]};
    const residueRanges=omittedRanges.filter(range=>{
      let cursor=range.start,outside='';
      for(const quoted of quotedRanges.filter(q=>q.start<range.end&&q.end>range.start).sort((a,b)=>a.start-b.start)){
        outside+=text.slice(cursor,Math.max(cursor,quoted.start));cursor=Math.max(cursor,Math.min(range.end,quoted.end));
      }
      outside+=text.slice(cursor,range.end);
      return /[^\p{P}\p{Z}\s]/u.test(outside);
    });
    const parts:string[]=[],retainedRanges:Array<Range&{projectedStart:number;projectedEnd:number}>=[];let cursor=0,projected=0;
    const retain=(end:number)=>{if(end>cursor){const value=text.slice(cursor,end);parts.push(value);
      retainedRanges.push({start:cursor,end,projectedStart:projected,projectedEnd:projected+value.length});projected+=value.length;}};
    for(const range of omittedRanges){retain(range.start);const marker='\n'+RETIRED_SOURCE_MARKER+'\n';parts.push(marker);projected+=marker.length;cursor=range.end;}
    retain(text.length);
    return {message:parts.join(''),omittedRanges,retainedRanges,residueRanges,additionalContextOmitted:residueRanges.length>0,sourceHash:digest(text)};
  };
}
