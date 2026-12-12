import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { agyDiagnosticFailure, classifyAgyFailure, isAgyModelSelectionFailure, isZeroTurnAgyFailure,
  type AgyInput, type AgyResult, type SpawnAgy } from './agy-process.ts';
import {OwnedAgyProcess,type LocalExecution,type LocalProcessOptions} from './agy-local-process.ts';
import type {ImageContent} from '@earendil-works/pi-ai';

/** Host-resolved original pages, never serialized into worker attempts or candidate text files. */
export type NativePageInput={id:string;image:ImageContent};
export type NativePageResolver=(sent:ReadonlySet<string>)=>NativePageInput[];

type Event = Record<string, unknown>;
const object = (v:unknown):v is Event => !!v && typeof v==='object' && !Array.isArray(v);
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export type AgySessionOptions={executable:string;cwd:string;model:string;conversationId?:string;
  /** Current host/source authorization, also invoked by native child repair turns. */
  beforeTurn?:()=>void;
  nativePages?:NativePageResolver;
  mode?:'plan'|'accept-edits';agent?:string;deadlineProfile?:'agy-long-v1';maximumTimeoutMs?:number;onEvent?:(event:Event)=>void;onFault?:(reason:string)=>void};

/** One owned process, one outstanding vendor turn. No automatic retry after an ambiguous send. */
export class AgySession {
  private options:AgySessionOptions;private spawnAgy:SpawnAgy;
  private child?:ChildProcessWithoutNullStreams;
  private local?:OwnedAgyProcess;private failing?:Promise<LocalExecution>;
  private localOptions:LocalProcessOptions;
  private buffer='';private bytes=0;private poisoned=false;private closed=false;
  private conversationId?:string;private turns=0;private usage?:Record<string,number>;
  private reportedModel?:string;private diagnostics='';
  private active?:{resolve:(r:AgyResult)=>void;started:number;stdout:string;stderr:string;
    timer:ReturnType<typeof setTimeout>;signal?:AbortSignal;abort:()=>void;result?:AgyResult;sawWork?:boolean;zeroTurnError?:string};
  constructor(options:AgySessionOptions,spawnAgy:SpawnAgy=spawn,localOptions:LocalProcessOptions={}){
    this.localOptions=localOptions;
    this.options=options.deadlineProfile?{...options}:options;this.spawnAgy=spawnAgy;
    if(!isAbsolute(options.executable)||!isAbsolute(options.cwd)||! /^[a-z0-9][a-z0-9.-]{0,100}$/.test(options.model)||
      (options.conversationId!==undefined&&!uuid.test(options.conversationId))||
      (options.agent!==undefined&&!/^[a-zA-Z0-9_-]{1,80}$/.test(options.agent)))throw Error('invalid-agy-session');
    this.conversationId=options.conversationId;
    if(options.deadlineProfile!==undefined&&options.deadlineProfile!=='agy-long-v1')throw Error('invalid-agy-session-deadline-profile');
    if(options.deadlineProfile&&options.maximumTimeoutMs===undefined)throw Error('invalid-agy-session-deadline');
    if(options.maximumTimeoutMs!==undefined&&(!Number.isInteger(options.maximumTimeoutMs)||options.maximumTimeoutMs<100||options.maximumTimeoutMs>(options.deadlineProfile==='agy-long-v1'?1800000:180000)))throw Error('invalid-agy-session-deadline');
  }
  get available(){return !this.poisoned&&!this.closed;}
  get busy(){return !!this.active;}
  get nativeConversationId(){return this.conversationId;}
  localExecution():LocalExecution|undefined{return this.local?.status();}
  onEvent(handler:(event:Event)=>void){this.options.onEvent=handler;}
  onFault(handler:(reason:string)=>void){this.options.onFault=handler;}
  private start(timeoutMs:number){
    const args=['--input-format','stream-json','--output-format','stream-json','--mode',this.options.mode??'plan',
      '--disable-slash-commands','--model',this.options.model,'--print-timeout',Math.ceil((this.options.maximumTimeoutMs??timeoutMs)/1000)+'s'];
    if(this.conversationId)args.push('--conversation',this.conversationId);
    if(this.options.agent)args.push('--agent',this.options.agent);
    const child=this.spawnAgy(this.options.executable,args,{cwd:this.options.cwd,shell:false,windowsHide:true});
    this.child=child;this.local=new OwnedAgyProcess(child,this.localOptions);child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',(chunk:string)=>{
      this.bytes+=Buffer.byteLength(chunk);if(this.bytes>2*1024*1024){this.fail('output-limit');return;}
      if(this.active)this.active.stdout+=chunk;
      // Retain raw output while stopping, but never interpret later envelopes or
      // deliver an already queued SUCCESS after a diagnostic poisoned the turn.
      if(this.poisoned)return;
      this.buffer+=chunk;
      let index:number;while((index=this.buffer.indexOf('\n'))>=0){
        const line=this.buffer.slice(0,index).trim();this.buffer=this.buffer.slice(index+1);
        if(!line)continue;
        let event:unknown;try{event=JSON.parse(line);}catch{this.fail('invalid-ndjson');return;}
        if(!object(event)){this.fail('invalid-ndjson');return;}
        try{this.options.onEvent?.(event);this.event(event);}catch{this.fail('event-journal-failed');return;}
      }
      // Deliver after the entire data chunk so duplicate result envelopes poison the turn.
      if(this.active?.result){const result=this.active.result;queueMicrotask(()=>{
        if(!this.poisoned&&this.active?.result===result)this.finish({...result,localExecution:this.local?.status()});
      });}
    });
    child.stderr.on('data',(chunk:string)=>{
      this.bytes+=Buffer.byteLength(chunk);this.diagnostics+=chunk;if(this.active)this.active.stderr+=chunk;
      if(this.bytes>2*1024*1024)this.fail('output-limit');
      else if(agyDiagnosticFailure.test(this.diagnostics))this.fail('cli-diagnostic-failure');
      else {const reason=classifyAgyFailure(this.diagnostics);if(reason)this.fail(reason);}
    });
    child.stdin.on('error',()=>this.fail('stdin-failed'));
    child.once('error',()=>this.fail('process-error'));
    child.once('close',code=>{
      if(this.child===child)this.child=undefined;
      const active=this.active;
      if(active&&!this.failing){
        if(active.zeroTurnError!==undefined){
          const diagnostics=active.stderr+' '+active.zeroTurnError;
          const failure=agyDiagnosticFailure.test(diagnostics)?'cli-diagnostic-failure':classifyAgyFailure(diagnostics);
          if(!failure&&code!==null&&code!==0&&!active.sawWork&&!this.buffer.trim()&&isAgyModelSelectionFailure(diagnostics)){
            this.poisoned=true;
            this.finish({state:'not-started',reason:'invalid-model-selection',wallMs:Date.now()-active.started,
              stdout:active.stdout,stderr:active.stderr,exitCode:code,localExecution:this.local?.status()});
            return;
          }
          this.fail(failure??'incomplete-result');
        }else this.fail('process-closed');
      }else if(!this.closed&&code!==0)this.fail('process-exit-failure');
    });
  }
  private event(event:Event){
    if(event.event==='init'){
      if(object(event.init)&&event.init.model!==undefined&&event.init.model!==this.options.model){this.fail('model-mismatch');return;}
      if(object(event.init)&&typeof event.init.model==='string')this.reportedModel=event.init.model;
      if(event.conversation_id!==undefined&&this.conversationId&&event.conversation_id!==this.conversationId){this.fail('conversation-mismatch');return;}
      if(event.conversation_id!==undefined){if(typeof event.conversation_id!=='string'||!uuid.test(event.conversation_id))this.fail('conversation-mismatch');else this.conversationId=event.conversation_id;}
      return;
    }
    if(event.event!=='result'){if(this.active)this.active.sawWork=true;return;}
    if(!this.active||this.active.result||this.active.zeroTurnError!==undefined){this.fail('duplicate-result');return;}
    const r=event.result;
    if(!object(r)||r.status!=='SUCCESS'||typeof r.response!=='string'||!r.response.trim()){
      const errorText=object(r)?`${r.status??''} ${r.error??''}`:'';
      const failure=agyDiagnosticFailure.test(errorText)?'cli-diagnostic-failure':classifyAgyFailure(errorText);
      // Wait for close so stderr and any contradictory envelopes can arrive before releasing the hold.
      if(!failure&&!this.turns&&!this.active.sawWork&&object(r)&&isZeroTurnAgyFailure(r)){
        this.active.zeroTurnError=errorText;return;
      }
      this.fail(failure??'incomplete-result');return;
    }
    if(typeof r.conversation_id!=='string'||!uuid.test(r.conversation_id)||
      (this.conversationId&&r.conversation_id!==this.conversationId)){this.fail('conversation-mismatch');return;}
    if(!object(r.usage)||['input_tokens','output_tokens','total_tokens'].some(k=>!Object.hasOwn(r.usage as object,k))||
      Object.values(r.usage).some(n=>typeof n!=='number'||!Number.isSafeInteger(n)||n<0)||
      typeof r.num_turns!=='number'||!Number.isSafeInteger(r.num_turns)||r.num_turns<=this.turns){this.fail('invalid-usage');return;}
    const usage=r.usage as Record<string,number>;
    const delta=this.usage&&Object.keys(usage).every(k=>this.usage![k]!==undefined&&usage[k]!>=this.usage![k]!)?
      Object.fromEntries(Object.entries(usage).map(([k,n])=>[k,n-this.usage![k]!])):undefined;
    this.conversationId=r.conversation_id;this.turns=r.num_turns;this.usage=usage;
    this.options.onEvent?.({event:'usage-observation',cumulativeUsage:usage,deltaUsage:delta??null,
      semantics:delta?'comparable-session-delta':'unknown-baseline'});
    this.active.result={state:'completed',conversationId:r.conversation_id,response:r.response,usage,
      numTurns:r.num_turns,...(this.reportedModel?{reportedModel:this.reportedModel}:{}),wallMs:Date.now()-this.active.started,
      stdout:this.active.stdout,stderr:this.active.stderr,exitCode:null};
  }
  private finish(result:AgyResult){const active=this.active;if(!active)return;this.active=undefined;
    clearTimeout(active.timer);active.signal?.removeEventListener('abort',active.abort);active.resolve(result);}
  private fail(reason:string):Promise<LocalExecution>{
    if(this.failing)return this.failing;
    this.poisoned=true;
    // close() is an intent, not a transport-terminal receipt. A diagnostic or
    // duplicate received while draining still invalidates the completed turn.
    if(!this.active){try{this.options.onFault?.(reason);}catch{/* The poisoned process must still terminate when its evidence sink fails. */}}
    const active=this.active;
    if(active){active.result=undefined;clearTimeout(active.timer);active.signal?.removeEventListener('abort',active.abort);}
    const pending=this.terminate().then(localExecution=>{
      try{this.options.onEvent?.({event:'local-execution',reason,localExecution});}catch{/* Result evidence still survives a journal sink failure. */}
      if(active&&this.active===active)this.finish({state:'unconfirmed',reason,wallMs:Date.now()-active.started,
        stdout:active.stdout,stderr:active.stderr,exitCode:localExecution.exitCode,localExecution});
      return localExecution;
    });
    this.failing=pending;void pending.finally(()=>{if(this.failing===pending)this.failing=undefined;});return pending;
  }
  private terminate():Promise<LocalExecution>{
    if(this.local)return this.local.stop();
    return Promise.resolve({state:'stopped',pid:null,observedAt:Date.now(),evidence:'not-spawned',exitCode:null,signal:null});
  }
  async turn(input:Pick<AgyInput,'prompt'|'timeoutMs'|'signal'>):Promise<AgyResult>{
    if(this.active)throw Error('agy-session-busy');
    const empty=(reason:string):AgyResult=>({state:'not-started',reason,wallMs:0,stdout:'',stderr:'',exitCode:null});
    if(!this.available)return empty('agy-session-unavailable');
    if(input.signal?.aborted)return empty('aborted');
    if(!input.prompt.trim()||Buffer.byteLength(input.prompt)>256*1024||!Number.isInteger(input.timeoutMs)||input.timeoutMs<100||input.timeoutMs>(this.options.maximumTimeoutMs??180000))return empty('invalid-input');
    try{this.options.beforeTurn?.();}catch(error){return empty('agy-turn-preflight:'+String(error));}
    return new Promise(resolve=>{
      const abort=()=>this.fail('aborted');
      this.active={resolve,started:Date.now(),stdout:'',stderr:'',timer:setTimeout(()=>this.fail('timeout'),input.timeoutMs+3000),signal:input.signal,abort};
      input.signal?.addEventListener('abort',abort,{once:true});this.bytes=0;this.diagnostics='';
      try{if(!this.child)this.start(input.timeoutMs);
        this.child!.stdin.write(JSON.stringify({event:'user',message:{content:input.prompt}})+'\n');
      }catch{this.fail('spawn-or-send-failed');}
    });
  }
  close():Promise<LocalExecution>{this.closed=true;return this.active?this.fail('aborted'):this.terminate();}
}
