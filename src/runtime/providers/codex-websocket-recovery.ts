import {getOpenAICodexWebSocketDebugStats,resetOpenAICodexWebSocketDebugStats} from '@earendil-works/pi-ai/api/openai-codex-responses';
import type {Models} from '@earendil-works/pi-ai';

type Stats={websocketFailures?:number;websocketFallbackActive?:boolean};
type State={seenFailures:number;consecutive:number;retryAt:number};

/**
 * pi-ai pins a session to SSE after one WebSocket failure until the process restarts (upstream #8125/#10721, not
 * planned). A long-lived Main would then lose WebSocket continuation for good. Before each request this re-arms
 * WebSocket once the session's cooldown has passed. Signal: consecutive WebSocket failures observed for the session;
 * the cooldown doubles with each one, starting at baseMs, hard ceiling maxMs. A request that used WebSocket without a
 * new failure clears the streak.
 */
export function codexWebSocketRecovery(o:{now?:()=>number;baseMs?:number;maxMs?:number;
  stats?:(sessionId:string)=>Stats|undefined;reset?:(sessionId:string)=>void}={}){
  const now=o.now??Date.now,baseMs=o.baseMs??30_000,maxMs=o.maxMs??30*60_000;
  const stats=o.stats??getOpenAICodexWebSocketDebugStats,reset=o.reset??resetOpenAICodexWebSocketDebugStats;
  const sessions=new Map<string,State>();
  const state=(id:string)=>{let s=sessions.get(id);if(!s){s={seenFailures:0,consecutive:0,retryAt:0};sessions.set(id,s);}return s;};
  return {
    beforeRequest(sessionId:string|undefined){
      if(!sessionId)return;
      const s=state(sessionId),current=stats(sessionId);
      if(current?.websocketFallbackActive&&now()>=s.retryAt){reset(sessionId);s.seenFailures=0;}
    },
    afterRequest(sessionId:string|undefined){
      if(!sessionId)return;
      const s=state(sessionId),current=stats(sessionId),failures=current?.websocketFailures??0;
      if(failures>s.seenFailures){
        s.consecutive+=failures-s.seenFailures;s.seenFailures=failures;
        s.retryAt=now()+Math.min(maxMs,baseMs*2**(s.consecutive-1));
      }else if(!current?.websocketFallbackActive)s.consecutive=0;
    },
    /** For inspection and tests. */
    state(sessionId:string){const s=sessions.get(sessionId);return s?{...s}:undefined;},
  };
}

/** Wrap Main's model access so every openai-codex request passes through the recovery above. */
export function withCodexWebSocketRecovery(models:Models,recovery=codexWebSocketRecovery()):Models{
  const wrap=(fn:Function)=>(model:{provider?:string},context:unknown,options?:{sessionId?:string;transport?:string})=>{
    const active=model?.provider==='openai-codex'&&options?.transport!=='sse';
    if(active)recovery.beforeRequest(options?.sessionId);
    const stream=fn(model,context,options);
    if(active)void stream.result().then(()=>recovery.afterRequest(options?.sessionId),()=>recovery.afterRequest(options?.sessionId));
    return stream;
  };
  return new Proxy(models,{get(target,key){
    const value=Reflect.get(target,key,target);
    if(key==='stream'||key==='streamSimple')return wrap((value as Function).bind(target));
    return typeof value==='function'?value.bind(target):value;
  }}) as Models;
}
