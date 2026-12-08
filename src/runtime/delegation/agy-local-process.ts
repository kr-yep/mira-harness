import {execFile,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomUUID} from 'node:crypto';

/** Local process evidence only. Neither a close nor taskkill proves vendor cancellation. */
export type LocalExecution = {state:'running'|'stopped'|'termination-unknown';pid:number|null;
  executorId?:string;
  observedAt:number;evidence:'child-close'|'not-spawned'|'termination-unconfirmed'|'owned-process';
  exitCode:number|null;signal:string|null;
  termination?:{method:'taskkill-tree'|'sigkill';state:'succeeded'|'failed'|'timeout'}};
export type LocalProcessOptions={waitMs?:number;platform?:string;
  terminate?:(child:ChildProcessWithoutNullStreams,done:(error?:Error|null)=>void)=>void};

/** Keep the original child handle after an uncertain stop; a subsequent close may retry.
 * A successful kill command is not a close receipt. No PID-only liveness inference. */
export class OwnedAgyProcess {
  private readonly executorId=randomUUID();
  readonly child:ChildProcessWithoutNullStreams;private options:LocalProcessOptions;
  private closed=false;private exitCode:number|null=null;private signal:string|null=null;
  private stopping?:Promise<LocalExecution>;private termination?:LocalExecution['termination'];
  private observedAt=Date.now();private listeners=new Set<()=>void>();
  constructor(child:ChildProcessWithoutNullStreams,options:LocalProcessOptions={}){
    this.child=child;this.options=options;
    if(options.waitMs!==undefined&&(!Number.isInteger(options.waitMs)||options.waitMs<1||options.waitMs>10000))throw Error('invalid-local-termination-wait');
    child.once('close',(code,signal)=>{this.closed=true;this.exitCode=code;this.signal=signal;this.observedAt=Date.now();
      for(const listener of this.listeners)listener();});
  }
  status():LocalExecution{return {state:this.closed?'stopped':this.termination?'termination-unknown':'running',
    executorId:this.executorId,
    pid:this.child.pid??null,observedAt:this.observedAt,evidence:this.closed?'child-close':this.termination?'termination-unconfirmed':'owned-process',
    exitCode:this.exitCode,signal:this.signal,...(this.termination?{termination:{...this.termination}}:{})};}
  stop():Promise<LocalExecution>{
    if(this.closed)return Promise.resolve(this.status());
    if(this.stopping)return this.stopping;
    const method=(this.options.platform??process.platform)==='win32'?'taskkill-tree':'sigkill';
    this.termination={method,state:'timeout'};this.observedAt=Date.now();
    const pending=new Promise<LocalExecution>(resolve=>{
      let done=false,commandDone=false;
      const finish=()=>{if(done)return;done=true;clearTimeout(timer);this.listeners.delete(changed);
        this.observedAt=Date.now();
        // Unknown children must not hold the host open indefinitely, but retain identity/handle.
        if(!this.closed){this.child.stdin.destroy();this.child.stdout.destroy();this.child.stderr.destroy();this.child.unref();}
        resolve(this.status());};
      const changed=()=>{if(this.closed&&commandDone)finish();};
      const timer=setTimeout(finish,this.options.waitMs??3500);this.listeners.add(changed);
      const callback=(error?:Error|null)=>{commandDone=true;this.termination={method,state:error?'failed':'succeeded'};changed();};
      try{
        if(this.options.terminate)this.options.terminate(this.child,callback);
        else if(method==='taskkill-tree'){
          if(!this.child.pid)callback(Error('missing-child-pid'));
          else execFile('C:/Windows/System32/taskkill.exe',['/PID',String(this.child.pid),'/T','/F'],
            {windowsHide:true,timeout:3000},callback);
        }else callback(this.child.kill('SIGKILL')?null:Error('child-kill-failed'));
      }catch(error){callback(error instanceof Error?error:Error('child-kill-failed'));}
    });
    this.stopping=pending;
    void pending.finally(()=>{if(this.stopping===pending)this.stopping=undefined;});
    return pending;
  }
}
