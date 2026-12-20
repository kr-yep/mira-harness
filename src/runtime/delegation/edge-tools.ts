import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {runEdge} from './edge-bridge.mjs';

const path=Type.String({minLength:1,maxLength:240});

export function edgeTools(options:{
  readWorkspaceFile:(path:string)=>{path:string;content:string};
  filterText:(text:string)=>string;
}){
  return defineExtension({name:'mira-edge',tools:[defineTool({
    name:'edge_search',
    description:'Read exact workspace excerpts with original 1-based line numbers. Give paths and literal case-insensitive queries, or select inclusive path/start/end ranges. Returns counts and bounded lines.',
    replay:'safe',executionMode:'sequential',
    parameters:Type.Object({
      paths:Type.Optional(Type.Array(path,{minItems:1,maxItems:8,uniqueItems:true})),
      queries:Type.Optional(Type.Array(Type.String({minLength:1,maxLength:256,pattern:'^[^\\r\\n\\u0000]+$'}),{minItems:1,maxItems:32})),
      select:Type.Optional(Type.Array(Type.Object({path,start:Type.Integer({minimum:1}),end:Type.Integer({minimum:1})},
        {additionalProperties:false}),{minItems:1,maxItems:8})),
      radius:Type.Optional(Type.Integer({minimum:0,maximum:10})),
      limit:Type.Optional(Type.Integer({minimum:1,maximum:100})),
    },{additionalProperties:false}),
    async execute({paths,queries,select,radius,limit},_api,{abortSignal}){
      if(select?(paths||queries||radius!==undefined||limit!==undefined):(!paths||!queries))
        throw Error('edge-search-input: give paths and queries, or select path/start/end ranges');
      abortSignal?.throwIfAborted();
      const sources=[...new Set(select?.map(range=>range.path)??paths)].map(file=>{
        const {path,content}=options.readWorkspaceFile(file);
        return {path,content};
      });
      const result=await runEdge({sources,...(select?{select}:{queries,radius,limit})},abortSignal);
      abortSignal?.throwIfAborted();
      const filter=options.filterText;
      const raw=JSON.stringify(result);
      const receiptTooLarge=()=>Error('edge-search-result-too-large: reduce limit or radius, or use read_files to page through long lines');
      if(Buffer.byteLength(raw)>65536)throw receiptTooLarge();
      const text=JSON.stringify({...result,
        matches:result.matches.map((match:{query:string;count:number;shown:number})=>({...match,query:filter(match.query)})),
        excerpts:result.excerpts.map((excerpt:{path:string;start:number;lines:string[]})=>({...excerpt,
          path:filter(excerpt.path),lines:filter(excerpt.lines.join('\n')).split('\n')})),
      });
      if(Buffer.byteLength(text)>65536)throw receiptTooLarge();
      return {output:[{type:'text',text}]};
    },
  }),...(process.env.MIRA_EDGE_FLOW==='1'?[defineTool({
    name:'edge_csv',
    description:'Aggregate full CSV or JSON object rows by column. JSON pointer defaults to root, e.g. /history. Optional groupBy and exact string filters (AND). Count, sum, mean, min/max, CSV extrema lines or JSON boolean counts.',
    replay:'safe',executionMode:'sequential',
    parameters:Type.Object({
      path,columns:Type.Array(path,{minItems:1,maxItems:12,uniqueItems:true}),
      groupBy:Type.Optional(path),filters:Type.Optional(Type.Record(Type.String(),Type.String())),pointer:Type.Optional(Type.String()),
    },{additionalProperties:false}),
    async execute({path,columns,groupBy,filters,pointer},_api,{abortSignal}){
      if(!/\.(csv|json)$/.test(path))throw Error('Expected a CSV or JSON path');
      const {content}=options.readWorkspaceFile(path);
      const result=await runEdge({content,columns,groupBy,filters,pointer:path.endsWith('.json')?pointer??'':undefined},abortSignal,'table');
      return {output:[{type:'text',text:options.filterText(JSON.stringify(result))}]};
    },
  })]:[])]});
}
