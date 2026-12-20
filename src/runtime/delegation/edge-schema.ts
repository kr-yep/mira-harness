import {digest} from '../main/main-journal.ts';
import type {MainJournal} from '../main/main-journal.ts';
import type {Field} from './edge-dream.ts';
import type {Flow,Options} from './edge-flow.ts';

export type SchemaCandidate={key:string;fields:Field[]};
type Pending=SchemaCandidate&{id:string;profile:string};
type Grade={id:string;requirements?:number;coverage?:number;interventions?:number};

export function schemaKey(o:Options,question:string,paths:string[],units:number){
  return 'edge-schema-v1:'+digest([o.directory,o.key,o.profile,question,[...paths].sort(),units]);
}

export function cachedFields(o:Options,key:string){
  return o.privacy?undefined:o.journal.get<Field[]|null>(key)??undefined;
}

export function saveCandidate(o:Options,f:Flow,key:string,fields:Field[]){
  if(o.privacy)return;
  f.schema={key,fields:fields.map(({name,type,dependsOn,also})=>({name,type,dependsOn,also}))};
}

export function recordSchema(journal:MainJournal,workKey:string,f:Flow,status:string){
  if(!f.schema)return;
  const {key,fields}=f.schema;
  if(f.boundary?.issues?.some(issue=>issue.cause==='planning')){
    if(f.boundary.schemaHit)journal.put(key,null);
    return;
  }
  if(status==='answered'&&f.adoption?.approved&&f.center?.reviewer&&
    f.center.reviewer!==f.center.author&&f.center.reviewer!==f.center.planner){
    const pending:Pending={key,fields,id:f.id,profile:f.profile};
    journal.put('edge-schema-pending:'+workKey,pending);
  }
}

export function gradeSchema(o:Options,sample:Grade,quality:number){
  if(o.privacy)return;
  const pending=o.journal.get<Pending>('edge-schema-pending:'+o.key);
  if(pending?.id!==sample.id||pending.profile!==o.profile)return;
  if(quality<100||(sample.requirements??100)<100||(sample.coverage??100)<100)
    o.journal.put(pending.key,null);
  else if(sample.requirements===100&&sample.coverage===100&&sample.interventions===0)
    o.journal.put(pending.key,pending.fields);
}
