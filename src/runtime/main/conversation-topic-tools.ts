import {join} from 'node:path';
import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {ConversationTopics,type TopicSource,type TopicRecord} from './conversation-topics.ts';
import {digest,type MainJournal} from './main-journal.ts';
import type {Binding} from './work-authority.ts';

export type TopicTurn={workId:string;revision:number;requestId:string;message:string;hash:string};
/** Labels are navigation hints. Source text remains in the authoritative conversation journal. */
export function conversationTopicTools(o:{directory:string;journal:MainJournal;binding:Binding;
  scopes:()=>string[];resolve:(ref:string)=>TopicTurn;current:()=>string;guard:()=>void}){
  const access=()=>({scopes:o.scopes().map(id=>'work:'+id)});
  const matches=(source:TopicSource)=>{try{const turn=o.resolve(source.ref);
    return turn.hash===source.hash&&turn.message.includes(source.quote);}catch{return false;}};
  const store=new ConversationTopics(join(o.directory,'topics.sqlite'),{verifySource:matches});
  const key=(revision:number)=>'topic-view:conversation:'+o.binding.workId+':'+revision;
  const record=(id:string)=>{
    const row=store.get(id,access());
    if(!matches(row.source)||'work:'+o.resolve(row.source.ref).workId!==row.scope)throw Error('conversation-topic-source-unavailable');
    return row;
  };
  const visible=()=>{
    if(o.scopes().length===0)return [];
    const rows:TopicRecord[]=[];let offset:number|null=0;
    do{const page=store.find(access(),{offset,limit:40});
      for(const item of page.items){const row=store.get(item.id,access());
        if(matches(row.source)&&'work:'+o.resolve(row.source.ref).workId===row.scope)rows.push(row);}
      offset=page.nextOffset;
    }while(offset!==null);
    return rows;
  };
  const fingerprint=()=>digest(visible());
  const valid=(revision:number)=>{const previous=o.journal.get<string>(key(revision));return previous===undefined||previous===fingerprint();};
  const observe=()=>o.journal.put(key(o.binding.revision),fingerprint());
  const guard=()=>{o.guard();if(!valid(o.binding.revision))throw Error('conversation-history-changed-reopen-and-amend');};
  const browse=(query='',offset=0,expectedView?:string)=>{
    if(typeof query!=='string'||query.length>200||!Number.isSafeInteger(offset)||offset<0)throw Error('invalid-topic-query');
    const all=visible(),view=digest(all);if(expectedView!==undefined&&expectedView!==view)throw Error('topic-view-changed');
    const terms=query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const selected=all.filter(row=>terms.every(term=>row.topics.some(label=>label.toLowerCase().includes(term))));
    return {enabled:true,view,total:selected.length,offset,nextOffset:offset+20<selected.length?offset+20:null,
      items:selected.slice(offset,offset+20).map(row=>({id:row.id,version:row.version,topics:row.topics,
        sourceRef:row.source.ref,...pickTurn(o.resolve(row.source.ref))}))};
  };
  const response=(value:unknown)=>({output:[{type:'text' as const,text:JSON.stringify(value)}]});
  const extension=defineExtension({name:'mira-conversation-topics',tools:[defineTool({
    name:'find_conversation_topics',description:'Find topic labels across conversations by label words, or browse with an empty query. Labels are hints; read the linked turn before relying on one.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({query:Type.String({maxLength:200}),offset:Type.Optional(Type.Integer({minimum:0}))},{additionalProperties:false}),
    async execute(args){guard();const result=browse(args.query,args.offset??0);observe();return response(result);}
  }),defineTool({
    name:'read_conversation_topic',description:'Show one topic link: its source quote, version and why it was labelled. Read the linked turn for more context.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({id:Type.String()},{additionalProperties:false}),
    async execute(args){guard();const result=record(args.id);observe();return response(result);}
  }),defineTool({
    name:'set_conversation_topics',description:'Label a substantive owner message with up to eight short topics, using a short exact quote of it. Reuse existing labels. To correct a label give its id and expectedVersion (omit quote to keep its source); an empty topics list removes it. Do not label greetings or put secrets in labels.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({id:Type.Optional(Type.String()),expectedVersion:Type.Integer({minimum:0}),
      quote:Type.Optional(Type.String({minLength:1,maxLength:4000})),topics:Type.Array(Type.String({minLength:1,maxLength:60}),{maxItems:8}),
      reason:Type.String({minLength:1,maxLength:1000})},{additionalProperties:false}),
    async execute(args,api){guard();
      const previous=args.id?record(args.id):undefined;
      const ref=previous?.source.ref??o.current(),turn=o.resolve(ref),quote=previous?.source.quote??args.quote;
      if(!quote||!turn.message.includes(quote)||(previous&&args.quote!==undefined&&args.quote!==quote))throw Error('topic-quote-not-in-source');
      const id=previous?.id??'topic-'+digest({ref,quote});
      const receipt=store.setTopics('op-'+digest({task:api.taskId,binding:o.binding}),{id,expectedVersion:args.expectedVersion,
        scope:'work:'+turn.workId,source:{ref,hash:turn.hash,quote},topics:args.topics,reason:args.reason},access());
      // A deliberate local edit replaces the observed navigation view; other readers still invalidate.
      observe();return response({receipt,record:store.get(id,access()),protocol:'Classification saved. No message was moved or re-executed.'});
    }
  })]});
  return {extension,browse,inspect:record,valid,
    inherit(revisions:number[]){if(revisions.some(r=>o.journal.get(key(r))!==undefined&&valid(r)))observe();},
    close:()=>store.close()};
}
function pickTurn({workId,revision,requestId}:TopicTurn){return {workId,revision,requestId};}
