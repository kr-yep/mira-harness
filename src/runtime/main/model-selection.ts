import {readFileSync} from 'node:fs';

type Card={provider:string;model:string;positioning:string;taskFit:string[];tradeoff:string;basis:string;
  sources:string[]};
type Catalog={observedAt:string;reviewBefore:string;cards:Card[];guidance:Record<string,string>};
type WorkerView={agy?:{models:Record<string,unknown>}|null;pi?:{models:Record<string,unknown>}|null;
  agents?:Record<string,{models:Record<string,unknown>}>};

/** Dated advisory data, loaded once per Main. No quota, authorization or dispatch decisions. */
export function loadModelSelectionGuide(url=new URL('../../../config/model-selection-cards.json',import.meta.url)){
  const data=JSON.parse(readFileSync(url,'utf8')) as Catalog;
  const cards=new Map(data.cards.map(card=>[card.provider+'/'+card.model,card]));
  const bases=data.cards.map(card=>card.basis),commonBasis=bases.sort((a,b)=>bases.filter(x=>x===b).length-bases.filter(x=>x===a).length)[0]??null;
  return (workers:WorkerView,now=Date.now(),{slim=false}={})=>{
    const routes:Record<string,{model:string;provider:string}[]>={};
    const add=(route:string,id:string,provider:string)=>{
      let model=id.replace(/:(off|minimal|low|medium|high|xhigh|max)$/,'');
      if(model.includes('/')){const at=model.indexOf('/');provider=model.slice(0,at);model=model.slice(at+1);}
      const isAgy=route==='agy'||route.startsWith('agy-');
      if(isAgy&&model.startsWith('claude-'))provider='anthropic';
      else if(isAgy&&provider==='unknown')provider='google';
      if(isAgy&&!cards.has(provider+'/'+model))model=model.replace(/-(low|medium|high|xhigh|max)$/,'');
      const items=routes[route]??=[];
      if(!items.some(item=>item.model===model&&item.provider===provider))items.push({model,provider});
    };
    for(const id of Object.keys(workers.agy?.models??{}))add('agy',id,'google');
    for(const [route,worker] of Object.entries(workers.agents??{}))
      for(const id of Object.keys(worker.models))add(route,id,route.startsWith('claude-')?'anthropic':'unknown');
    // Notes shared by every card are sent once (2026-11-20: 25 cards repeated them, ~6 KB of the harness output budget).
    return {observedAt:data.observedAt,reviewRequired:now>=Date.parse(data.reviewBefore),guidance:data.guidance,
      cardNotes:slim?{state:'advisory'}:{state:'advisory',basis:commonBasis,
        localTaskQuality:'Use separately scoped routingEvidence/pastResults; vendor positioning and taskFit are not local acceptance.'},
      profiles:Object.fromEntries(Object.entries(routes).map(([route,models])=>[route,models.map(({provider,model})=>{
        const card=cards.get(provider+'/'+model);
        if(!card)return {model,provider,state:'unprofiled',positioning:null,
          limitation:slim?'No exact model card. Use route capabilities and task evidence.':
            'No exact model card; do not borrow another version\'s capabilities. Use actual route capabilities and task evidence.'};
        if(slim)return {model,provider,state:'profiled',positioning:card.positioning,taskFit:card.taskFit,sources:card.sources};
        const {basis,...rest}=card;
        return basis===commonBasis?rest:{...rest,basis};
      })]))};
  };
}
