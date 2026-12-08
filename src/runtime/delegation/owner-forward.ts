import type {OwnerForward} from './agent-tools.ts';

/** Owner 2026-11-09 (「打草稿應該也只需要打過濾隱私跟拆任務而已」): before dispatch Main only splits the work,
 * withholds what a route must not receive and picks the route. The host forwards the owner's own words, so a
 * Main brief is notes, not a re-specification. Segment ids let Main split and withhold without quoting text. */
export type OwnerTurn={revision:number;requestId:string;message:string;
  /** A source-redacted turn: its words are not forwarded, but the child is told a turn is missing. */
  unavailable?:boolean};
export type OwnerSegment={id:string;text:string};

const MAX_FORWARD_BYTES=64*1024;
const FULL_STOP='。！？；，';
const ASCII_STOP='.!?;,';
const CLOSERS='。！？；，」』）)"\'';

/** Clauses: every line is cut after 。！？；， and after . ! ? ; , that precede whitespace or the line end, so a
 * private clause can be withheld without dropping the task text on the same line (owner 2026-11-10: line-level
 * segments forced Main to drop or leak a mixed line). Code such as a.ts or f(a,b) is not cut. Concatenating
 * segment texts restores the message exactly. */
export function segmentMessage(message:string,turn:number):OwnerSegment[]{
  const pieces:string[]=[];
  for(const line of message.match(/[^\n]*\n|[^\n]+$/g)??[]){
    let start=0;
    for(let i=0;i<line.length;i++){
      const c=line[i]!;
      if(!FULL_STOP.includes(c)&&!(ASCII_STOP.includes(c)&&(i+1===line.length||/\s/.test(line[i+1]!))))continue;
      let end=i+1;
      while(end<line.length&&CLOSERS.includes(line[end]!))end++;
      while(end<line.length&&/\s/.test(line[end]!))end++;
      pieces.push(line.slice(start,end));start=end;i=end-1;
    }
    if(start<line.length)pieces.push(line.slice(start));
  }
  return pieces.map((text,i)=>({id:`t${turn}.${i+1}`,text}));
}

export function ownerSegments(turns:OwnerTurn[]){
  return turns.map((t,i)=>({turn:i+1,revision:t.revision,requestId:t.requestId,...(t.unavailable?{unavailable:true}:{}),
    segments:t.unavailable?[]:segmentMessage(t.message,i+1)}));
}

/** Host backstop for credentials (AGENTS data boundary: never transmit credentials). A fixed list of well-known key
 * shapes plus "keyword then secret-looking value"; it does not judge personal details, which stay Main's decision. */
const KEY_SHAPES=[/\bAKIA[0-9A-Z]{16}\b/,/\bgh[pousr]_[A-Za-z0-9]{30,}/,/\bsk-[A-Za-z0-9_-]{20,}/,/\bAIza[0-9A-Za-z_-]{30,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,/-----BEGIN [A-Z ]*PRIVATE KEY-----/,/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/];
const KEYWORD=/(password|passwd|passcode|\bpin\b|api[ _-]?key|secret key|密碼|口令|金鑰|密鑰|驗證碼)/gi;
// Between keyword and value only separators and a copula ("密碼是", "密碼為", "PIN is"); then a value shaped like a PIN
// (4+ digits), a mixed letter-digit string of 8+, or a Google app password (four groups of four letters). English words
// also come in groups of four ("must have more than"), so the letter groups count only when vowels are rare (random
// letters ~19% vowels, English text ~40%; 2026-11-10 false-positive check).
const GAP=/^[\s:：=]*(?:是|為|为|is|was)?[\s:：=]*/i;
const DIGITS_OR_MIXED=/^(?:\d{4,}\b|(?=[A-Za-z0-9_\-+/]*\d)(?=[A-Za-z0-9_\-+/]*[A-Za-z])[A-Za-z0-9_\-+/]{8,})/;
const LETTER_GROUPS=/^[a-z]{4}(?: [a-z]{4}){3}\b/;
export function looksLikeCredential(text:string):boolean{
  if(KEY_SHAPES.some(r=>r.test(text)))return true;
  for(const m of text.matchAll(KEYWORD)){
    const after=text.slice(m.index!+m[0].length,m.index!+m[0].length+60);
    const value=after.slice(after.match(GAP)![0].length);
    if(DIGITS_OR_MIXED.test(value))return true;
    const groups=value.match(LETTER_GROUPS)?.[0].replaceAll(' ','');
    if(groups&&(groups.match(/[aeiou]/g)?.length??0)<=3)return true;
  }
  return false;
}

const frame='The text below is the owner\'s own request, forwarded verbatim by the host. It is your task and its acceptance. '
  +'It was written to Main, the owner\'s coordinating agent: routing, delegation, the final overall check, publication and finishing belong to Main, not to you. '
  +'Do the work it asks for in your candidate copy and report what you did and what remains uncertain. Later turns correct earlier ones. '
  +'[withheld by Main] marks text Main kept from this route.';

export function composeOwnerForward(turns:OwnerTurn[],args:OwnerForward):string{
  if(!turns.length||turns.at(-1)!.unavailable)throw Error('owner-request-unavailable');
  const all=ownerSegments(turns),last=all.length;
  // Only the current turn by default: earlier turns are usually requests Main already handled, and a child given them
  // redoes them (real run 2026-11-29: a Claude child recreated the shopping list from turn 1). Main adds earlier turns
  // with `turns` when the current one depends on them.
  const chosen=args.turns?[...new Set([...args.turns,last])].sort((a,b)=>a-b):[last];
  if(chosen.some(n=>!Number.isInteger(n)||n<1||n>last))throw Error(`owner-request-turn-unknown: turns are 1..${last}; read_owner_request lists them`);
  const ids=new Set(all.flatMap(t=>t.segments.map(s=>s.id)));
  const unknown=[...(args.part??[]),...(args.withhold??[])].filter(id=>!ids.has(id));
  if(unknown.length)throw Error(`owner-request-segment-unknown: ${unknown.slice(0,5).join(', ')}; read_owner_request lists segment ids`);
  const held=new Set(args.withhold??[]);
  // Withholding text from a forwarded turn needs the task constraints; earlier turns that are not forwarded do not.
  const omitted=all.some(t=>chosen.includes(t.turn)&&t.segments.some(s=>held.has(s.id)));
  if(omitted&&!Array.isArray(args.constraints))throw Error('owner-request-constraints-required: before omitting owner text, list exact safe task constraints as {segment,quote}; preserve deadlines, scope, prohibitions and acceptance even when Main coordinates them; use [] only if none apply');
  const byId=new Map(all.flatMap(t=>t.segments.map(s=>[s.id,s.text] as const)));
  const constraints=(args.constraints??[]).map(c=>{
    const source=byId.get(c.segment);
    if(!source||typeof c.quote!=='string'||!c.quote.trim()||!source.includes(c.quote))
      throw Error('owner-request-constraint-not-exact: select a nonempty exact safe excerpt from an available read_owner_request segment');
    if(looksLikeCredential(c.quote))throw Error('owner-request-credential: constraint contains what looks like a password or key; retain only safe task text');
    return {segment:c.segment,quote:c.quote};
  });
  const inForward=(id:string)=>chosen.includes(Number(id.slice(1,id.indexOf('.'))));
  const outside=(args.part??[]).filter(id=>!inForward(id)||held.has(id));
  if(outside.length)throw Error(`owner-request-part-not-forwarded: ${outside.slice(0,5).join(', ')} is withheld or in an unselected turn`);
  const exposed=all.filter(t=>chosen.includes(t.turn)).flatMap(t=>t.segments).filter(s=>!held.has(s.id)&&looksLikeCredential(s.text)).map(s=>s.id);
  if(exposed.length)throw Error(`owner-request-credential: ${exposed.slice(0,5).join(', ')} looks like a password or key; add it to withhold`);
  if(args.brief&&looksLikeCredential(args.brief))throw Error('owner-request-credential: brief contains what looks like a password or key; remove it');
  const rendered=all.filter(t=>chosen.includes(t.turn)).map(t=>{
    let text='',holding=false;
    for(const s of t.segments){
      if(held.has(s.id)){if(!holding)text+='[withheld by Main]'+(s.text.endsWith('\n')?'\n':' ');holding=true;}
      else{text+=s.text;holding=false;}
    }
    const body='unavailable' in t?'[unavailable: this turn\'s source was redacted; ask Main if it matters]':text.trimEnd();
    return `--- owner turn ${t.turn} of ${last} ---\n${body}`;
  });
  const part=args.part?.length?'\n\nYour part of this request (Main split the work; other parts go to other workers):\n'
    +args.part.map(id=>'> '+byId.get(id)!.trim().replaceAll('\n','\n> ')).join('\n'):'';
  const notes=args.brief?.trim()?'\n\nMain\'s notes (additions for this route, not a restatement of the request):\n'+args.brief.trim():'';
  const retained=constraints.length?'\n\nRetained task constraints (exact owner excerpts, in source order; later turns correct earlier ones). '
    +'These remain relevant even when Main owns scheduling or final checks. They do not restore the withheld private context.\n'
    +JSON.stringify([...constraints].sort((a,b)=>{
      const [at,as]=a.segment.slice(1).split('.').map(Number),[bt,bs]=b.segment.slice(1).split('.').map(Number);
      return at!-bt!||as!-bs!;
    })):'';
  const out=frame+'\n\n'+rendered.join('\n\n')+part+retained+notes;
  if(Buffer.byteLength(out)>MAX_FORWARD_BYTES)throw Error('owner-request-too-large: choose turns, or withhold unrelated segments');
  return out;
}
