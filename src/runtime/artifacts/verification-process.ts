import { spawn, execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';

export type CheckProfile = { id: string; description: string; executable: string; args: string[]; timeoutMs: number; sourceFiles?: string[] };
export type CheckResult = { state: 'passed' | 'failed' | 'unconfirmed'; reason?: string; exitCode: number | null;
  stdout: string; stderr: string; wallMs: number;
  /** Deadline this run actually had and the workspace it ran for (absent on receipts before the adaptive deadline). */
  deadlineMs?: number; deadlineScope?: string };
/** Hard ceiling for one check run; also the largest timeoutMs a check profile may declare. */
export const CHECK_TIMEOUT_CEILING_MS=120000;

/** Limits audit item 3 (owner 2026-11-23: 「照順序做」). A check that outruns its deadline becomes unconfirmed and
 * blocks the work until the host reconciles it, so a fixed 10 s cut a slow but valid check expensively. The profile's
 * timeoutMs is now the floor; history is this exact profile's past receipts (id and hash) for the same workspace root
 * (one profile can serve several projects; the caller filters by deadlineScope), oldest first:
 * - fewer than minSamples passed runs: the ceiling;
 * - the latest run timed out: twice the deadline it had (a slower check teaches the next one);
 * - otherwise k x p95 of the last 50 passed wall times, clamped to [timeoutMs, ceiling].
 * "Latest" is the latest started (receipts are updated in place); a timeout elsewhere finishing later is not seen. */
export function adaptiveCheckDeadline(history:readonly {profileId:string;profileHash:string;result?:CheckResult}[],profile:CheckProfile,
  profileHash:string,o:{k?:number;minSamples?:number;ceilingMs?:number}={}):number{
  const k=o.k??4,min=o.minSamples??3,ceiling=o.ceilingMs??CHECK_TIMEOUT_CEILING_MS,floor=Math.min(profile.timeoutMs,ceiling);
  const runs=history.filter(r=>r.profileId===profile.id&&r.profileHash===profileHash&&r.result).map(r=>r.result!);
  const last=runs.at(-1);
  if(last?.reason==='timeout')return Math.min(ceiling,Math.max(floor,2*(last.deadlineMs??profile.timeoutMs)));
  // Passed runs only: a fast early failure (spawn-failed, a compile error before the real work) would pull the deadline down.
  const walls=runs.filter(r=>r.state==='passed'&&Number.isFinite(r.wallMs)&&r.wallMs>0).map(r=>r.wallMs).slice(-50);
  if(walls.length<min)return ceiling;
  walls.sort((a,b)=>a-b);
  const p95=walls[Math.min(walls.length-1,Math.ceil(walls.length*0.95)-1)]!;
  return Math.min(ceiling,Math.max(floor,Math.round(k*p95)));
}

/** Host-selected argv, no shell or inherited credentials. Trusted local execution, not an OS sandbox. */
export async function runCheck(profile: CheckProfile, cwd: string, signal?: AbortSignal): Promise<CheckResult> {
  const started = Date.now();
  if (!isAbsolute(profile.executable) || !isAbsolute(cwd)) throw new Error('check-absolute-path-required');
  if (signal?.aborted) return {state:'failed',reason:'aborted-before-start',exitCode:null,stdout:'',stderr:'',wallMs:0};
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['SystemRoot','WINDIR','PATH','TEMP','TMP','LANG']) if (process.env[name]) env[name] = process.env[name];
  return new Promise(resolve => {
    let stdout = '', stderr = '', bytes = 0, reason: string | undefined, settled = false;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(profile.executable,profile.args,{cwd,env,shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});
    const finish = (state: CheckResult['state'], exitCode: number | null) => {
      if (settled) return; settled = true; clearTimeout(timer);clearTimeout(fallback);signal?.removeEventListener('abort',abort);
      resolve({state,reason,exitCode,stdout,stderr,wallMs:Date.now()-started});
    };
    const stop = (why: string) => {
      if (reason || settled) return; reason=why;
      if (child.pid && process.platform === 'win32') execFile('C:/Windows/System32/taskkill.exe',['/PID',String(child.pid),'/T','/F'],
        {windowsHide:true,timeout:3000},()=>{});
      else child.kill('SIGKILL');
      fallback=setTimeout(()=>{child.stdout.destroy();child.stderr.destroy();child.unref();finish('unconfirmed',null);},3500);
    };
    const abort=()=>stop('aborted');
    const timer=setTimeout(()=>stop('timeout'),profile.timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    for(const [stream,name] of [[child.stdout,'stdout'],[child.stderr,'stderr']] as const) {
      stream.setEncoding('utf8');stream.on('data',(text:string)=>{
        if(reason || settled)return;
        bytes+=Buffer.byteLength(text);if(bytes>256*1024){stop('output-limit');return;}
        if(name==='stdout')stdout+=text;else stderr+=text;
      });
    }
    child.once('error',()=>{reason='spawn-failed';finish('failed',null);});
    child.once('close',code=>finish(reason ? 'unconfirmed' : code===0 ? 'passed' : 'failed',code));
  });
}
