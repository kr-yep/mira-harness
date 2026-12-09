import {spawn} from 'node:child_process';
import {realpathSync,statSync} from 'node:fs';
import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import type {ApprovalGate} from '../host/approval-gate.ts';

const SECRET_ENV_PATTERN=/^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|OPENROUTER|LLAMA|VLLM|MIRA|CLAUDE|CODEX|AGY|TAILSCALE)_|_(?:API_KEY|TOKEN|SECRET|PASSWORD|COOKIE)$/i;
const DEFAULT_TIMEOUT_MS=20_000;
const DEFAULT_MAX_OUTPUT_BYTES=16_384;

export function sanitizeWorkspaceEnv(env:NodeJS.ProcessEnv):NodeJS.ProcessEnv{
  const out:NodeJS.ProcessEnv={};
  for(const [key,value] of Object.entries(env)){
    if(value!==undefined&&!SECRET_ENV_PATTERN.test(key))out[key]=value;
  }
  return out;
}

export type WorkspaceCommandResult={
  ok:boolean;
  exitCode:number|null;
  timedOut:boolean;
  aborted:boolean;
  stdout:string;
  stderr:string;
};

function killProcessTree(pid:number|undefined):void{
  if(!pid||pid<=0)return;
  if(process.platform==='win32'){
    try{const killer=spawn('taskkill',['/pid',String(pid),'/t','/f'],{windowsHide:true,stdio:'ignore'});killer.unref();}catch{}
    return;
  }
  try{process.kill(pid,'SIGKILL');}catch{}
}

export async function executeWorkspaceCommand(opts:{
  command:string;
  cwd:string;
  timeoutMs?:number;
  maxOutputBytes?:number;
  signal?:AbortSignal;
}):Promise<WorkspaceCommandResult>{
  const cwd=realpathSync(opts.cwd);
  if(!statSync(cwd).isDirectory())throw Error('workspace-command-invalid-cwd');
  if(typeof opts.command!=='string'||!opts.command.trim())throw Error('workspace-command-empty');
  const timeoutMs=Math.min(60_000,Math.max(1_000,opts.timeoutMs??DEFAULT_TIMEOUT_MS));
  const maxBytes=Math.max(256,opts.maxOutputBytes??DEFAULT_MAX_OUTPUT_BYTES);
  const shell=process.platform==='win32'
    ?{file:'powershell.exe',args:['-NoProfile','-NonInteractive','-Command',opts.command]}
    :{file:'/bin/sh',args:['-c',opts.command]};

  if(opts.signal?.aborted)return {ok:false,exitCode:null,timedOut:false,aborted:true,stdout:'',stderr:''};

  return new Promise<WorkspaceCommandResult>((resolve,reject)=>{
    const child=spawn(shell.file,shell.args,{
      cwd,
      windowsHide:true,
      stdio:['ignore','pipe','pipe'],
      env:sanitizeWorkspaceEnv(process.env),
    });
    const collect=()=>{
      let size=0,truncated=false;const chunks:Buffer[]=[];
      return {
        push(raw:Buffer|string){
          if(truncated)return;
          const chunk=Buffer.isBuffer(raw)?raw:Buffer.from(raw);
          const room=maxBytes-size;
          if(chunk.length<=room){chunks.push(chunk);size+=chunk.length;return;}
          if(room>0)chunks.push(chunk.subarray(0,room));
          truncated=true;
        },
        text(){
          const body=Buffer.concat(chunks).toString('utf8').replace(/\uFFFD+$/,'');
          return truncated?body+'\n...[truncated]':body;
        },
      };
    };
    const stdout=collect(),stderr=collect();
    child.stdout?.on('data',d=>stdout.push(d));
    child.stderr?.on('data',d=>stderr.push(d));

    let timedOut=false,aborted=false,settled=false;
    const done=(exitCode:number|null)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      if(opts.signal)opts.signal.removeEventListener('abort',onAbort);
      resolve({ok:exitCode===0&&!timedOut&&!aborted,exitCode,timedOut,aborted,stdout:stdout.text(),stderr:stderr.text()});
    };
    const timer=setTimeout(()=>{timedOut=true;killProcessTree(child.pid);},timeoutMs);
    timer.unref?.();
    const onAbort=()=>{aborted=true;killProcessTree(child.pid);};
    if(opts.signal)opts.signal.addEventListener('abort',onAbort,{once:true});

    child.once('error',err=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      if(opts.signal)opts.signal.removeEventListener('abort',onAbort);
      reject(err);
    });
    child.once('close',code=>done(code));
  });
}

export function workspaceCommandExtension(o:{
  workspaceRoot:string;
  workId:string;
  approvalGate:ApprovalGate;
  guard:()=>void;
  execute?:typeof executeWorkspaceCommand;
}){
  const execute=o.execute??executeWorkspaceCommand;
  return defineExtension({
    name:'mira-workspace-command',
    tools:[defineTool({
      name:'run_workspace_command',
      description:'Run a shell command inside the workspace after L2 owner approval. Never bypasses host privacy or network limits.',
      replay:'unsafe',
      executionMode:'sequential',
      parameters:Type.Object({
        command:Type.String({minLength:1,maxLength:500}),
        timeoutMs:Type.Optional(Type.Integer({minimum:1000,maximum:60000})),
      },{additionalProperties:false}),
      async execute(args,_api,context){
        o.guard();
        const cwd=realpathSync(o.workspaceRoot);
        const decision=await o.approvalGate.request({
          workId:o.workId,
          kind:'workspace-command',
          title:'允許在工作區執行指令？',
          detail:`目錄：${cwd}\n指令：${args.command}`,
          signal:context.abortSignal,
        });
        if(decision!=='approved'){
          return {output:[{type:'text' as const,text:JSON.stringify({ok:false,error:'workspace-command-denied',decision})}]};
        }
        const result=await execute({command:args.command,cwd,timeoutMs:args.timeoutMs,signal:context.abortSignal});
        return {output:[{type:'text' as const,text:JSON.stringify(result)}]};
      },
    })],
  });
}
