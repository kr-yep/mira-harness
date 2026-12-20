import {runEdge} from './edge-bridge.mjs';
import {looksLikeCredential} from './owner-forward.ts';

type Turn={revision:number;requestId:string;source?:string;message:string;outcome?:{state:string;message?:string}};
type RecallInput={question:string;turns:Turn[];project?:string[];knowledge?:string[];unavailable?:number};
type Quote={source:string;text:string};
type Ranked=Quote&{score:number;order:number};
const budgets={decisions:4600,state:950,knowledge:1300,history:1900};
type Layer=keyof typeof budgets;
type Recall=Record<Layer,Quote[]>&{omitted:number};
type Batch=Pick<RecallInput,'question'>&{turns:(Omit<Turn,'outcome'>&{outcome?:{state:string};recent:boolean})[];project:string[];knowledge:string[]};
type Result=Record<Layer,Ranked[]>&{omitted:number};
const layers=Object.keys(budgets) as Layer[];
const localOnly=/不連外|不外傳|不要上傳|僅本機|只用本機|不用雲端|不給雲端|offline|local.only/i;
const BATCH_BYTES=512*1024;

/** Select a temporary prompt view. The original journal and accepted notes remain local. */
export async function recallEdge(input:RecallInput,signal?:AbortSignal):Promise<Recall>{
  const chosen:Record<Layer,Ranked[]>={decisions:[],state:[],knowledge:[],history:[]};
  let omitted=input.unavailable??0;
  let batch:Batch={question:input.question,turns:[],project:[],knowledge:[]};
  let bytes=0,sequence=0;
  const flush=async()=>{
    if(!bytes)return;
    signal?.throwIfAborted();
    const part:Result=await runEdge(batch,signal,'recall');
    omitted+=part.omitted;
    for(const layer of layers){
      chosen[layer].push(...part[layer].map(q=>({...q,order:sequence+q.order,
        source:q.source.replace(/^(project|knowledge):/, (_,tag)=>tag+':batch-'+sequence+':')})));
      // A later batch can still outrank these entries. Bound retained candidates as history grows.
      chosen[layer].sort((a,b)=>b.score-a.score||b.order-a.order);
      if(chosen[layer].length>32)omitted+=chosen[layer].splice(32).length;
    }
    sequence+=Math.max(batch.turns.length,batch.project.length,batch.knowledge.length)+1;
    batch={question:input.question,turns:[],project:[],knowledge:[]};
    bytes=0;
  };
  const reserve=async(value:unknown)=>{
    const size=Buffer.byteLength(JSON.stringify(value))+1;
    if(bytes+size>BATCH_BYTES)await flush();
    bytes+=size;
  };
  // Keep large inputs within the Rust request limit and keep piece references distinct.
  function* pieces(text:string){
    const size=64*1024;
    for(let start=0;start<text.length;){
      let end=Math.min(text.length,start+size);
      if(end<text.length){
        const previousBreak=text.lastIndexOf('\n',end-1);
        if(previousBreak>start)end=previousBreak+1;
        else if(/[\uD800-\uDBFF]/.test(text[end-1]!))end--;
      }
      yield {text:text.slice(start,end),start,end};
      start=end;
    }
  }
  for(const [i,turn] of input.turns.entries()){
    // A past local-only turn does not become shareable later because a new route is available.
    if(localOnly.test(turn.message)||looksLikeCredential(turn.message)){omitted++;continue;}
    const source=turn.source??'revision:'+turn.revision+':request:'+turn.requestId;
    for(const part of pieces(turn.message)){
      const last=part.end===turn.message.length;
      const entry={revision:turn.revision,requestId:turn.requestId,
        source:part.start||!last?source+'#offset-'+part.start:source,message:part.text,
        outcome:last&&turn.outcome?{state:turn.outcome.state}:undefined,recent:last&&i>=input.turns.length-2};
      await reserve(entry);
      batch.turns.push(entry);
    }
  }
  for(const layer of ['project','knowledge'] as const)for(const item of input[layer]??[]){
    if(localOnly.test(item)||looksLikeCredential(item)){omitted++;continue;}
    for(const part of pieces(item)){
      await reserve(part.text);
      batch[layer].push(part.text);
    }
  }
  await flush();
  const result:Recall={decisions:[],state:[],knowledge:[],history:[],omitted};
  for(const layer of layers){
    let used=0;
    const ids=new Set<string>(),selected:Ranked[]=[];
    for(const quote of chosen[layer]){
      if(ids.has(quote.text)&&layer!=='state')continue;
      const cost=Buffer.byteLength(JSON.stringify({source:quote.source,text:quote.text}))+1;
      if(used+cost>budgets[layer]){result.omitted++;continue;}
      selected.push(quote);
      ids.add(quote.text);
      used+=cost;
    }
    result[layer]=selected.sort((a,b)=>a.order-b.order).map(({source,text})=>({source,text}));
  }
  return result;
}
