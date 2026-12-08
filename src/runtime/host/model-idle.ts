/** Idle GPU release for the local Main (owner 2026-11-22: 「在我開mira時他要是開的 不是常駐」; 2026-11-28 design).
 *
 * The local model holds about 22 GB of VRAM. When the owner has not written for a while and no turn is running, the
 * host stops it and starts it again before the next message runs (about 80 s, shown as 「正在叫醒 Mira…」).
 *
 * Adaptive wait: the signal is the owner's own recent gaps between messages. The wait is 1.5 × the 90th percentile of
 * the last 20 gaps under two hours (gaps longer than that are separate sittings), kept between a 5-minute floor (a stop
 * and restart costs ~80 s, so shorter waits would churn) and the owner's 30-minute ceiling. With fewer than 5 gaps the
 * wait is 15 minutes. Gaps are kept in a small state file so a host restart does not forget them. */
import {readFileSync,writeFileSync,renameSync,existsSync} from 'node:fs';

export type ModelControl={start():Promise<unknown>;stop():Promise<unknown>;ready?():Promise<unknown>};
export type ModelState='running'|'stopping'|'stopped'|'starting'|'failed';
export type IdleOptions={busy:()=>boolean;stateFile?:string;onState?:(state:ModelState)=>void;
  beforeRelease?:()=>Promise<void>;now?:()=>number;ceilingMs?:number;waitMs?:()=>number};
const HOUR=3600_000,MIN=60_000;

export function idleWait(gaps:readonly number[],{floor=5*MIN,ceiling=30*MIN,fallback=15*MIN}={}):number{
  const recent=gaps.filter(g=>g>0&&g<2*HOUR).slice(-20);
  if(recent.length<5)return Math.min(fallback,ceiling);
  const sorted=[...recent].sort((a,b)=>a-b),p90=sorted[Math.floor(0.9*(sorted.length-1))]!;
  return Math.max(floor,Math.min(ceiling,Math.round(p90*1.5)));
}

export class IdleModelRelease{
  private control:ModelControl;private o:IdleOptions;
  private gaps:number[]=[];private last=0;private timer:ReturnType<typeof setTimeout>|undefined;
  private current:ModelState='running';private pending:Promise<void>|undefined;private closed=false;
  // A failed stop may leave the model resident: retry it a few times, each after the normal wait (review 2026-11-29).
  private stopFailures=0;
  // Set when a stop was declined because another launcher owns the model: it may stop it later, so each message
  // checks through start() (which reuses a verified running model) instead of assuming it is still up.
  private external=false;
  constructor(control:ModelControl,o:IdleOptions){
    this.control=control;this.o=o;
    if(o.stateFile&&existsSync(o.stateFile))try{const saved=JSON.parse(readFileSync(o.stateFile,'utf8'));
      if(Array.isArray(saved.gaps))this.gaps=saved.gaps.filter((g:unknown)=>typeof g==='number'&&Number.isFinite(g)).slice(-50);}
    catch{/* a damaged file only loses history */}
    // The launcher starts the model before the host, so the wait starts now.
    this.arm();
  }
  get state():ModelState{return this.current;}
  wait():number{return this.o.waitMs?.()??idleWait(this.gaps,{ceiling:this.o.ceilingMs??30*MIN});}
  private set(state:ModelState){this.current=state;this.o.onState?.(state);}
  private save(){if(!this.o.stateFile)return;const temp=this.o.stateFile+'.tmp';
    try{writeFileSync(temp,JSON.stringify({gaps:this.gaps.slice(-50)}));renameSync(temp,this.o.stateFile);}catch{/* history is optional */}}
  /** Call when an owner message is about to run. Resolves once the model is running; rejects if it cannot start. */
  async activity():Promise<void>{
    const now=(this.o.now??Date.now)();if(this.last)this.gaps.push(now-this.last);this.last=now;this.save();
    clearTimeout(this.timer);await this.ensureRunning();this.arm();
  }
  /** Call when the work ends, so the wait counts from the end of the work, not from the message. */
  settled():void{if(!this.closed&&this.current==='running')this.arm();}
  private arm(){clearTimeout(this.timer);if(this.closed)return;
    this.timer=setTimeout(()=>void this.release(),this.wait());this.timer.unref?.();}
  private releasable(){return !this.closed&&(this.current==='running'||(this.current==='failed'&&this.stopFailures>0));}
  private async release(){
    if(!this.releasable())return;
    if(this.o.busy()){this.arm();return;}
    await this.serial(async()=>{
      try{await this.o.beforeRelease?.();}catch{/* optional; never keep the GPU for it */}
      if(!this.releasable())return;
      // Synchronous re-check right before stopping: MainService registers a job synchronously when a message is
      // admitted, so a message that arrived during beforeRelease is seen here (ensureRunning does not wait on this lock).
      if(this.o.busy()){this.arm();return;}
      this.set('stopping');
      // stop() resolves false when the model is not this host's to stop (another launcher started it): leave it running.
      try{const stopped=await this.control.stop()!==false;this.stopFailures=0;this.external=!stopped;this.set(stopped?'stopped':'running');}
      catch{this.stopFailures++;this.set('failed');if(this.stopFailures<3)this.arm();}
    });
  }
  async ensureRunning():Promise<void>{
    if(this.current==='running'&&!this.external)return;
    await this.serial(async()=>{
      if(this.current==='running'&&!this.external)return;
      // Another launcher's model that still answers is used as it is: a readiness check, no lease and no start, so
      // that launcher holding the lease (for example while it loads) never fails the message (final review 2026-11-29).
      if(this.current==='running'&&this.external&&this.control.ready)try{await this.control.ready();return;}catch{/* gone or loading */}
      // It did not answer, or this host stopped it: a real wake, shown as 「正在叫醒」.
      this.set('starting');
      try{await this.control.start();this.stopFailures=0;this.set('running');}catch(error){this.set('failed');throw error;}
    });
  }
  private async serial(step:()=>Promise<void>){
    while(this.pending)await this.pending.catch(()=>{});
    const run=step();this.pending=run;try{await run;}finally{if(this.pending===run)this.pending=undefined;}
  }
  close():void{this.closed=true;clearTimeout(this.timer);}
}
