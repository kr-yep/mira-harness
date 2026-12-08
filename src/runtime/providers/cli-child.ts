import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {OwnedAgyProcess} from '../delegation/agy-local-process.ts';

/** One owned native CLI child for a Main model gateway: no shell, bounded output, whole-tree stop on abort, deadline or
 * a caller-defined forbidden event. `stopConfirmed` is true only when the whole tree is known to be gone; a stop that fails or
 * never confirms resolves after a hard deadline with stopConfirmed false, and the caller must treat the child as possibly alive. */
export type CliChildInput={executable:string;args:string[];stdin:string;env:Record<string,string>;cwd:string;signal?:AbortSignal;timeoutMs:number;
  /** Called once per COMPLETE stdout line, in order, before the next chunk is read. Returning a reason stops the child at once. */
  onLine?:(line:string)=>string|undefined};
export type CliChildResult={stdout:string;stderr:string;exitCode:number|null;stopped:boolean;reason?:string;
  /** Only meaningful when stopped: false means the child may still be running. */
  stopConfirmed?:boolean;
  /** The line that triggered an onLine stop, kept as evidence (bounded). */
  breachLine?:string};
export const MAX_CHILD_OUTPUT_BYTES=4*1024*1024;
const MAX_LINE_CHARS=2*1024*1024;

export const runCliChild=({executable,args,stdin,env,cwd,signal,timeoutMs,onLine}:CliChildInput):Promise<CliChildResult>=>new Promise(resolve=>{
  if(signal?.aborted){resolve({stdout:'',stderr:'',exitCode:null,stopped:true,reason:'aborted',stopConfirmed:true});return;}
  let child;
  try{child=spawn(executable,args,{cwd,env,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});}
  catch{resolve({stdout:'',stderr:'',exitCode:null,stopped:true,reason:'spawn-error',stopConfirmed:true});return;}
  const owned=new OwnedAgyProcess(child),out:Buffer[]=[],err:Buffer[]=[],decoder=new StringDecoder('utf8');
  let bytes=0,errBytes=0,settled=false,stopped:string|undefined,confirmed:boolean|undefined,breach:string|undefined,rest='';
  let timer:NodeJS.Timeout|undefined,hard:NodeJS.Timeout|undefined;
  const finish=(exitCode:number|null,stopConfirmed?:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);clearTimeout(hard);signal?.removeEventListener('abort',abort);
    resolve({stdout:Buffer.concat(out).toString('utf8'),stderr:Buffer.concat(err).toString('utf8').slice(0,2000),exitCode,stopped:stopped!==undefined,
      ...(stopped?{reason:stopped,stopConfirmed:stopConfirmed??confirmed??false}:{}),...(breach?{breachLine:breach}:{})});};
  const stop=(why:string,line?:string)=>{if(stopped)return;stopped=why;if(line)breach=line.slice(0,4000);
    // A stop that never confirms must not hang the caller forever; it resolves with stopConfirmed false.
    hard=setTimeout(()=>finish(null,false),8000);
    void owned.stop().then(receipt=>{confirmed=receipt.state==='stopped';finish(null,confirmed);},()=>finish(null,false));};
  const abort=()=>stop('aborted');signal?.addEventListener('abort',abort,{once:true});
  timer=setTimeout(()=>stop('timeout'),timeoutMs);
  child.stdout.on('data',(chunk:Buffer)=>{
    bytes+=chunk.length;if(bytes>MAX_CHILD_OUTPUT_BYTES){stop('output-limit');return;}
    out.push(chunk);
    if(!onLine||stopped)return;
    rest+=decoder.write(chunk);
    let at=rest.indexOf('\n');
    while(at>=0&&!stopped){const line=rest.slice(0,at);rest=rest.slice(at+1);const reason=line.trim()?onLine(line):undefined;if(reason){stop(reason,line);return;}at=rest.indexOf('\n');}
    if(rest.length>MAX_LINE_CHARS)stop('line-limit');
  });
  child.stderr.on('data',(chunk:Buffer)=>{if(errBytes<4000){errBytes+=chunk.length;err.push(chunk);}});
  child.on('error',()=>{if(!stopped)stopped='spawn-error';finish(null,true);});
  child.on('close',code=>{
    // A final line without a newline is still judged before the result is accepted.
    if(onLine&&!stopped){const tailLine=(rest+decoder.end()).trim();if(tailLine){const reason=onLine(tailLine);if(reason){stopped=reason;breach=tailLine.slice(0,4000);}}}
    finish(code,true);});
  child.stdin.on('error',()=>{});child.stdin.end(stdin);
});
