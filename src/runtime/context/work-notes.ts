import {Type} from 'typebox';
import {defineExtension,defineTool,GenerationTask,hook} from '@earendil-works/pi-durable';
import {digest,type MainJournal} from '../main/main-journal.ts';
import type {Binding} from '../main/work-authority.ts';
import {historicalTurnIndex,type workContinuity} from '../main/work-continuity.ts';
type View=ReturnType<typeof workContinuity>;
type Turn=View['turns'][number];
type Quote={source:string;kind:'user'|'assistant';quote:string;hash:string;start:number;end:number};
type Frontier={source:string;hash:string;characters:number};
type Note={id:string;binding:Binding;note:string;through:string;count:number;basis:string;quotes:Quote[];coveredSources?:string[];knowledgeRevisions?:number[];recoveryPending?:boolean;recoveryCoveredCharacters?:number;recoveryFrontiers?:Frontier[]};
type ReadReceipt={binding:Binding;source:string;kind:'user'|'assistant';hash:string;offset:number;length:number;requestSource?:string};
const protocol='Your earlier working note, not a new request. Later owner corrections override it; check find_work_history/read_work_turn when the exact wording matters.';
const basis=(turns:Turn[])=>digest(turns.map(t=>({source:t.source,message:t.message,origin:t.origin,
  contextStatus:t.contextStatus??null,omittedRanges:t.omittedRanges??[],additionalContextOmitted:t.additionalContextOmitted??false,
  replyOmitted:t.replyOmitted??false})));
const clean=(turn:Turn)=>!turn.omittedRanges?.length&&!turn.additionalContextOmitted;
const body=(turn:Turn,kind:'user'|'assistant')=>kind==='user'?turn.message:turn.outcome?.message;

// Unicode codepoint offsets without retaining a full character array.
function characterPage(text:string,offset:number,length:number){
  let totalCharacters=0,start=text.length,end=text.length;
  for(let i=0;i<text.length;){
    if(totalCharacters===offset)start=i;
    if(totalCharacters===offset+length)end=i;
    const first=text.charCodeAt(i++);
    if(first>=0xd800&&first<=0xdbff&&i<text.length){
      const next=text.charCodeAt(i);if(next>=0xdc00&&next<=0xdfff)i++;
    }
    totalCharacters++;
  }
  return {text:text.slice(start,end),totalCharacters};
}

/** One immutable note per tool invocation; accepted raw history remains authoritative. */
export function workingNotes(o:{journal:MainJournal;binding:Binding;guard:()=>void;view:()=>View;currentSource:()=>string;knowledgeValid?:(revision:number)=>boolean}){
  const prefix='work-note:'+o.binding.workId+':';
  const readyKey='work-recovery-ready:'+o.binding.workId+':'+o.binding.revision;
  let recoveryView:View|undefined;
  const source=(view:View,id:string,kind:'user'|'assistant')=>{
    const turn=view.turns.find(t=>t.source===id&&t.origin==='user');
    if(!turn||body(turn,kind)===undefined)throw Error('work-history-source-unavailable');return turn;
  };
  const validate=(note:Note,view:View,allowPending=false)=>{
    if(note.recoveryPending&&!allowPending)return false;
    const position=view.turns.findIndex(t=>t.source===note.through);
    if(note.binding.workId!==o.binding.workId||position<0||position+1!==note.count||basis(view.turns.slice(0,position+1))!==note.basis)return false;
    if(o.knowledgeValid&&(note.knowledgeRevisions??[note.binding.revision,...view.turns.slice(0,note.count).map(t=>t.revision)])
      .some(revision=>!o.knowledgeValid!(revision)))return false;
    return note.quotes.every(q=>{const turn=view.turns.find(t=>t.source===q.source&&t.origin==='user');
      const text=turn&&body(turn,q.kind);return !!turn&&clean(turn)&&text!==undefined&&digest(text)===q.hash&&text.slice(q.start,q.end)===q.quote;});
  };
  const project=(view:View,noteId?:string|null,force=false)=>{
    if(!force&&view.status.bytes<=view.status.maxBytes)return view;
    // A newer invalid note must not revive an older interpretation it superseded.
    // An existing revision keeps its selected note; new notes take effect on the next rotation.
    const candidate=noteId===null?undefined:noteId===undefined?o.journal.latestEntry<Note>(prefix):o.journal.get<Note>(prefix+noteId);
    const note=candidate&&validate(candidate,view)?candidate:undefined;
    // Do not force a full reread merely because an unrelated source changed.
    if(!note)return view;
    const original=JSON.parse(view.text);
    const prefixCount=note.count;
    const workingNote={protocol,id:note.id,note:note.note,
      coveredTurns:note.count,through:note.through,quotes:note.quotes,
      originalHistoryAvailable:!view.status.excludedRevisions.length&&!view.status.redactedTurns};
    // Explicit handoffs must carry the model's state note even when raw user
    // history is short. Retain every original turn too whenever it fits.
    const projected:Record<string,unknown>[]=historicalTurnIndex(view.turns);
    let projectedTurns=0;
    const serialize=()=>JSON.stringify({...original,turns:projected,workingNote,
      archival:{evictedUserTurns:projectedTurns,
        protocol:'Omitted owner messages may hold requirements: read the indexed source before depending on the note.'}});
    let text=serialize();
    if(Buffer.byteLength(text)>view.status.maxBytes){
      // Drop result navigation first. This changes no authoritative input or stored result.
      for(let i=0;i<prefixCount;i++){
        if(projected[i]!.archivedReply)projected[i]!.replyAvailable=true;
        delete projected[i]!.archivedReply;
      }
      text=serialize();
      let projectedBytes=Buffer.byteLength(text),counterBytes=Buffer.byteLength(JSON.stringify(projectedTurns)),changed=false;
      const candidates=view.turns.slice(0,prefixCount).map((turn,index)=>({turn,index}))
        .sort((a,b)=>(a.turn.origin==='host-continuation'?-1:b.turn.origin==='host-continuation'?1:0)||b.turn.message.length-a.turn.message.length);
      for(const {turn,index} of candidates){
        if(projectedBytes<=view.status.maxBytes)break;
        const totalCharacters=[...turn.message].length;
        const previousRowBytes=Buffer.byteLength(JSON.stringify(projected[index]));
        const {message:_,...row}=projected[index]!;
        projected[index]={...row,archivedInput:{source:turn.source,totalCharacters,readWith:'read_work_turn'}};
        if(turn.origin==='user')projectedTurns++;
        // Only this JSON array element and the counter change. Delimiters and
        // property order stay fixed; encode each changed unit, then the final view.
        const nextCounterBytes=Buffer.byteLength(JSON.stringify(projectedTurns));
        projectedBytes+=Buffer.byteLength(JSON.stringify(projected[index]))-previousRowBytes+nextCounterBytes-counterBytes;
        counterBytes=nextCounterBytes;changed=true;
      }
      if(changed)text=serialize();
    }
    const bytes=Buffer.byteLength(text);
    if(!force&&bytes>=view.status.bytes)return view;
    return {...view,text,status:{...view.status,bytes,rawBytes:view.status.bytes,projectedTurns,evictedUserTurns:projectedTurns,
      noteId:note.id},
      assertFits(){if(bytes>view.status.maxBytes)throw Error('work-history-exceeds-context-budget');}};
  };
  const forHandoff=(id:string)=>{
    o.guard();const view=o.view(),note=o.journal.get<Note>(prefix+id);
    if(!note||note.binding.revision!==o.binding.revision||!validate(note,view)||
      note.through!==view.turns.at(-1)?.source||note.count!==view.turns.length)throw Error('context-handoff-note-not-current');
    const projected=project(view,id,true);projected.assertFits();return {id:note.id,hash:digest(note)};
  };
  const response=(value:unknown)=>({output:[{type:'text' as const,text:JSON.stringify(value)}]});
  const kind=Type.Union([Type.Literal('user'),Type.Literal('assistant')]);
  const coverage=(view:View=o.view())=>{
    if(!recoveryView)return {gaps:[],coveredCharacters:0,frontiers:[] as Frontier[]};
    let requestSource:string|undefined;
    try{requestSource=o.currentSource();}catch{/* No accepted request yet: only a valid saved draft can retain progress. */}
    const reads=o.journal.entries<ReadReceipt>('evidence:work-history-').filter(r=>r.binding.workId===o.binding.workId&&
      r.binding.revision===o.binding.revision&&requestSource!==undefined&&r.requestSource===requestSource);
    const latest=o.journal.latestEntry<Note>(prefix);
    const retained=latest&&validate(latest,view,true)?latest:undefined,frontiers:Frontier[]=[];
    const gaps:Array<{source:string;kind:'user'|'assistant';offset:number;totalCharacters:number}>=[];
    let coveredCharacters=0;
    // Recover requirements exhaustively; archived results are read only when relevant.
    for(const turn of recoveryView.turns.filter(t=>t.origin==='user'))for(const kind of ['user'] as const){
      if(body(turn,kind)===undefined)continue;
      const visible=view.turns.find(t=>t.source===turn.source&&t.origin==='user'),text=visible&&body(visible,kind);
      if(text===undefined){gaps.push({source:turn.source,kind,offset:0,totalCharacters:[...body(turn,kind)!].length});continue;}
      const hash=digest(text),size=[...text].length;
      const spans=reads.filter(r=>r.source===turn.source&&r.kind===kind&&r.hash===hash).sort((a,b)=>a.offset-b.offset);
      let end=Math.min(size,retained?.recoveryFrontiers?.find(f=>f.source===turn.source&&f.hash===hash)?.characters??0);
      for(const r of spans){if(r.offset>end)break;end=Math.max(end,Math.min(size,r.offset+r.length));}
      coveredCharacters+=end;
      if(end)frontiers.push({source:turn.source,hash,characters:end});
      if(end<size)gaps.push({source:turn.source,kind,offset:end,totalCharacters:size});
    }
    return {gaps,coveredCharacters,frontiers};
  };
  const recoveryDraft=(view:View=o.view())=>{
    const note=o.journal.latestEntry<Note>(prefix);
    if(!note?.recoveryPending||note.binding.revision!==o.binding.revision)return undefined;
    // An invalid newest candidate must not revive an older interpretation.
    if(!validate(note,view,true))return undefined;
    return note;
  };
  const readyNote=(view:View=o.view())=>{
    const saved=o.journal.latestEntry<{id:string}>(readyKey+':')??o.journal.get<{id:string}>(readyKey);if(!saved)return undefined;
    const note=o.journal.get<Note>(prefix+saved.id);return note&&validate(note,view)?note:undefined;
  };
  const ready=(view:View=o.view())=>!!readyNote(view);
  const recoveryStatus=(view:View=o.view())=>{
    const {gaps,coveredCharacters}=coverage(view),isReady=!!recoveryView&&ready(view),draft=recoveryDraft(view);
    const batchCharacters=8000,uncheckpointedCharacters=Math.max(0,coveredCharacters-(draft?.recoveryCoveredCharacters??0));
    return {active:!!recoveryView,ready:isReady,unreadSources:gaps.length,next:gaps.slice(0,1),
      coveredCharacters,batchCharacters,uncheckpointedCharacters,
      draftId:draft?.id??null,
      nextAction:isReady?'continue-current-request':!gaps.length||uncheckpointedCharacters>=batchCharacters?'checkpoint_work':'read_work_turn',
      semanticCompletenessProven:false};
  };
  return {project,forHandoff,knowledgeRevisions(view:View):number[]{
    if(!('noteId' in view.status))return [];
    const note=o.journal.get<Note>(prefix+view.status.noteId);
    return note?note.knowledgeRevisions??[note.binding.revision,...view.turns.slice(0,note.count).map(t=>t.revision)]:[];
  },recovery(view:View){
    if(view.status.bytes<=view.status.maxBytes)return undefined;
    recoveryView=view;
    const text=JSON.stringify({protocol:'Earlier messages in this conversation are too large for the context; nothing was lost. Browse them with find_work_history (empty query) and read the unread ones with read_work_turn in batches, saving checkpoint_work after each batch. When all are read, save a final checkpoint and continue the task. Read the earlier messages your answer depends on before answering. Other tools stay blocked until the final checkpoint.',
      work:o.binding,mode:'history-recovery',priorTurns:view.turns.length,rawBytes:view.status.bytes,
      excludedRevisions:view.status.excludedRevisions.length,redactedTurns:view.status.redactedTurns,
      toolsBeforeReady:['find_work_history','read_work_turn','checkpoint_work','mira_memory (read only)','read_resources','retract_memory']});
    return {text,status:recoveryStatus,assertTool(name:string){
      // mira_memory is registered with action=read only and additionalProperties=false.
      // It retrieves this revision's immutable earlier output; it cannot write memory.
      if(!ready()&&!['find_work_history','read_work_turn','checkpoint_work','mira_memory','read_resources','retract_memory'].includes(name))throw Error('history-recovery-required');
    }};
  },verify(id:string){o.guard();const receipt=o.journal.get<ReadReceipt>('evidence:'+id);
    if(!receipt||receipt.binding.workId!==o.binding.workId||receipt.binding.revision!==o.binding.revision||
      digest(body(source(o.view(),receipt.source,receipt.kind),receipt.kind))!==receipt.hash)throw Error('work-history-evidence-not-current');
  },extension:defineExtension({name:'mira-work-notes',hooks:[hook(GenerationTask,{beforeRequest(request){
    if(!recoveryView)return;
    o.guard();
    const view=o.view();
    // Request-only host feedback, refreshed for EVERY inference; never an accepted
    // user turn, saved summary, permission, or automatic readiness transition.
    return {messages:[{role:'user' as const,timestamp:0,content:[{type:'text' as const,text:JSON.stringify({
      kind:'history-recovery-progress',work:o.binding,recovery:recoveryStatus(view),
      ...(()=>{const note=readyNote(view);return note?{recoveredContext:JSON.parse(project(view,note.id,true).text)}:{};})(),
      ...(()=>{const draft=recoveryDraft(view);return draft?{draft:{id:draft.id,note:draft.note,quotes:draft.quotes,
        recoveryPending:true,
        reviewedCharacters:draft.recoveryCoveredCharacters??0}}:{};})(),
      protocol:'Follow recovery.nextAction: read the next unread messages, then update the checkpoint with checkpoint_work. When nothing is unread, save the final checkpoint.'
    })}]},...request.messages]};
  }})],tools:[defineTool({
    name:'find_work_history',description:'Search this conversation\'s earlier owner messages (literal words; an empty query browses). Read a hit with read_work_turn before relying on it.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({query:Type.String({maxLength:200}),offset:Type.Optional(Type.Integer({minimum:0}))},{additionalProperties:false}),
    async execute(args){o.guard();const view=o.view(),terms=args.query.trim().toLowerCase().split(/\s+/).filter(Boolean),offset=args.offset??0;
      const rows=view.turns.filter(t=>t.origin==='user'&&terms.every(term=>t.message.toLowerCase().includes(term)));
      return response({total:rows.length,items:rows.slice(offset,offset+20).map(t=>({source:t.source,revision:t.revision,
        requestId:t.requestId,preview:characterPage(t.message,0,160).text,redacted:!clean(t),replyAvailable:!!t.outcome})),
        nextOffset:offset+20<rows.length?offset+20:null,excludedRevisions:view.status.excludedRevisions,
        ...(recoveryView?{recovery:recoveryStatus()}:{})});}
  }),defineTool({
    name:'read_work_turn',description:'Read an excerpt of an earlier owner message or of your earlier reply in this conversation (source=current-request for the current message). Offsets count characters.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({source:Type.String(),kind:Type.Optional(kind),offset:Type.Optional(Type.Integer({minimum:0})),length:Type.Optional(Type.Integer({minimum:1,maximum:4000}))},{additionalProperties:false}),
    async execute(args){o.guard();const id=args.source==='current-request'?o.currentSource():args.source,kind=args.kind??'user',turn=source(o.view(),id,kind);
      const text=body(turn,kind)!,offset=args.offset??0,length=args.length??2000,page=characterPage(text,offset,length);if(offset>=page.totalCharacters)throw Error('work-history-offset-out-of-range');
      const receipt={binding:o.binding,source:id,kind,hash:digest(text),offset,length,requestSource:o.currentSource()};const receiptId='work-history-'+digest(receipt);
      o.journal.fixed('evidence:'+receiptId,receipt);return response({source:id,kind,
        ...(kind==='assistant'?{historical:true}:{}),text:page.text,
        offset,nextOffset:offset+length<page.totalCharacters?offset+length:null,totalCharacters:page.totalCharacters,redacted:!clean(turn),
        ...(recoveryView?{recovery:recoveryStatus()}:{})});}
  }),defineTool({
    name:'checkpoint_work',description:'Save a short working note for later turns or a context handoff: the goal, constraints still active and what is left, with exact owner quotes where the wording matters. Skip greetings and unchanged notes.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({note:Type.String({minLength:1,maxLength:3000}),quotes:Type.Array(Type.Object({source:Type.String(),kind:Type.Optional(kind),quote:Type.String({minLength:1,maxLength:2000})},{additionalProperties:false}),{minItems:1,maxItems:8})},{additionalProperties:false}),
    async execute(args,api){o.guard();const view=o.view(),current=o.currentSource();
      if(!view.turns.some(t=>t.source===current&&t.origin==='user'&&clean(t)))throw Error('work-note-current-input-unavailable');
      const quotes:Quote[]=args.quotes.map(q=>{
        const id=q.source==='current-request'?current:q.source,kind=q.kind??'user',turn=source(view,id,kind),text=body(turn,kind)!;
        const start=text.indexOf(q.quote);if(!clean(turn)||start<0||text.indexOf(q.quote,start+1)>=0)throw Error('work-note-quote-not-exact-or-ambiguous');
        return {source:id,kind,quote:q.quote,hash:digest(text),start,end:start+q.quote.length};
      });
      if(!quotes.some(q=>q.kind==='user'))throw Error('work-note-user-source-required');
      if(quotes.some((q,i)=>quotes.slice(0,i).some(p=>p.source===q.source&&p.kind===q.kind&&q.start<p.end&&p.start<q.end)))throw Error('work-note-overlapping-quotes');
      if(Buffer.byteLength(JSON.stringify({note:args.note,quotes}))>24000)throw Error('work-note-too-large');
      const recovered=recoveryView?coverage():undefined;
      const id='note-'+digest({binding:o.binding,task:api.taskId}),note:Note={id,binding:o.binding,note:args.note,
        through:view.turns.at(-1)!.source,count:view.turns.length,basis:basis(view.turns),quotes,
        coveredSources:view.turns.map(t=>t.source),
        // User originals do not inherit the obsolete external dependencies of a
        // suppressed assistant answer. New notes still bind every visible answer
        // and the current revision's own sources; existing note dependencies stay immutable.
        knowledgeRevisions:[...new Set([o.binding.revision,...view.turns.filter(t=>t.outcome&&!t.replyOmitted).map(t=>t.revision)])],
        ...(recovered?{recoveryCoveredCharacters:recovered.coveredCharacters,recoveryFrontiers:recovered.frontiers,
          ...(recovered.gaps.length?{recoveryPending:true}:{})}:{})};
      o.journal.fixed(prefix+id,note);
      if(recovered&&!recovered.gaps.length&&project(o.view(),id).status.bytes<=view.status.maxBytes)o.journal.fixed(readyKey+':'+id,{id});
      return response({id,coveredTurns:note.count,through:note.through,authority:'assistant-interpretation-only',originalHistoryAvailable:true,
        ...(recoveryView?{recovery:recoveryStatus()}:{})});}
  })]})};
}
