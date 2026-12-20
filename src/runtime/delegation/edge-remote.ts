import type {Flow,Options} from './edge-flow.ts';
import {digest} from '../main/main-journal.ts';
import {edgeFreeDispatch,EdgeFreeError} from './edge-free.ts';
import {edgePaidDispatch} from './edge-paid.ts';

type Remote=Flow['remote'][number];
export async function routerStep(o:Options,f:Flow,route:string,index:number|string,brief:string){
  const id='edge-'+route+'-'+digest([f.id,index]),key='flow-'+route+':'+id;
  const saved=o.journal.get<Remote & {input:string}>(key),input=digest(brief);
  if(saved&&saved.input!==input)throw Error('edge-router-source-changed');
  let receipt:Remote=saved??{state:'unconfirmed'};
  if(!saved){
    o.assertCurrent();o.signal?.throwIfAborted();
    o.journal.fixed(key,{input,state:'unconfirmed'});
    try{
      const result=route==='paid'
        ?await edgePaidDispatch(o.piCli!,brief,id,o.paid!.directory,{task:f.id,...o.paid!},o.signal)
        :await edgeFreeDispatch(o.piCli!,brief,id,o.directory,o.reserve,o.signal);
      receipt={state:'completed',...result};
    }catch(error){
      receipt=error instanceof EdgeFreeError?{state:error.state,reason:error.message,...error.receipt}:{state:'unconfirmed'};
    }
    o.journal.put(key,{input,...receipt});
  }
  const {state,model,tokens,cost,reason,cache,timings}=receipt;
  f.remote.push({state,model,tokens,cost,reason,cache,timings});
  if(!saved)for(const [name,ms] of Object.entries(timings??{}))f.timings[name]=(f.timings[name]??0)+ms;
  return {state,response:receipt.response};
}
