import {constants,closeSync,copyFileSync,fchmodSync,fstatSync,lstatSync,mkdirSync,mkdtempSync,openSync,opendirSync,
  readSync,renameSync,rmdirSync,unlinkSync,writeFileSync,type Stats} from 'node:fs';
import {dirname,isAbsolute,join,parse,relative,resolve,sep} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Script,createContext} from 'node:vm';
import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {applyReplacements,type Replacement} from '../artifacts/exact-edits.ts';
import type {ApprovalGate,ApprovalRequest} from '../host/approval-gate.ts';
import {describeDeleteApproval,describeWriteApproval,judgeCommand,type CloudJudgeFn} from '../host/command-judge.ts';
import {classifyRead,classifyWrite,classifyCommand,effectiveDecision,resolvePermissionPath,isPermissionMode,
  type EffectiveDecision,type PermissionDecision,type PermissionMode,type PermissionPolicy,type Tier,type WriteOp} from '../host/permission-policy.ts';
import {executeWorkspaceCommand} from './workspace-command.ts';

const tools=['read_path','list_path','search_paths','write_path','edit_path','delete_path','run_command'] as const;
type ToolName=typeof tools[number];
type ToolKind='read'|'write'|'command';
type AuditOutcome='success'|'denied'|'timeout'|'aborted'|'approval-unavailable'|'error';
export type PermissionAuditEntry={
  at:string; workId:string; tool:ToolName; tier:Tier; decision:EffectiveDecision; mode:PermissionMode;
  target:string; cwd?:string; outcome:AuditOutcome; reason:string; backupPath?:string;
};
export type MachineToolsOptions={
  policy:PermissionPolicy; stateDirectory:string; workId:string; defaultCwd:string; mainIsLocal:boolean;
  getMode:()=>PermissionMode; guard:()=>void; approvalGate?:ApprovalGate; maskText?:(text:string)=>string;
  judgeCommand?:CloudJudgeFn;
  execute?:typeof executeWorkspaceCommand;
};

const MAX_FILE=1024*1024, PAGE_BYTES=32768, SEARCH_BYTES=48*1024, MAX_VISITED=4096, MAX_SCANNED=16*MAX_FILE;
const auditName='permission-audit.jsonl';
const textDecoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const pathKey=(path:string)=>process.platform==='win32'?path.toLowerCase():path;
const errno=(error:unknown)=>(error as NodeJS.ErrnoException)?.code;
const refusal=(code:string):never=>{throw Error(code);};
const sameFile=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino&&a.birthtimeMs===b.birthtimeMs&&
  a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs&&a.mode===b.mode&&a.nlink===b.nlink;

function auditRow(line:string,workId:string):PermissionAuditEntry|undefined {
  try{
    const e=JSON.parse(line);
    if(e?.workId===workId&&typeof e.at==='string'&&tools.includes(e.tool)&&['L0','L1','L2','L3'].includes(e.tier)&&
      ['allow','ask','deny'].includes(e.decision)&&isPermissionMode(e.mode)&&typeof e.target==='string'&&
      ['success','denied','timeout','aborted','approval-unavailable','error'].includes(e.outcome)&&typeof e.reason==='string'&&
      (e.cwd===undefined||typeof e.cwd==='string')&&(e.backupPath===undefined||typeof e.backupPath==='string'))return e;
  }catch{/* Ignore malformed and incomplete lines. */}
}

/** Read from the tail so a state refresh does not load the entire append-only log. */
export function readPermissionAudit(auditFile:string,workId:string,limit=20):PermissionAuditEntry[] {
  if(!Number.isSafeInteger(limit)||limit<=0)return [];
  let fd:number;
  try{fd=openSync(auditFile,'r');}catch(error){if(errno(error)==='ENOENT')return [];throw error;}
  try{
    const found:PermissionAuditEntry[]=[],block=Buffer.alloc(8192);
    let end=fstatSync(fd).size,tail=Buffer.alloc(0);
    while(end>0){
      const start=Math.max(0,end-block.length);
      const size=readSync(fd,block,0,end-start,start);
      const chunk=Buffer.concat([block.subarray(0,size),tail]);
      let lineEnd=chunk.length;
      for(let i=chunk.length-1;i>=0;i--){
        if(chunk[i]!==10)continue;
        const entry=auditRow(chunk.subarray(i+1,lineEnd).toString('utf8'),workId);
        if(entry)found.push(entry);
        if(found.length===limit)return found.reverse();
        lineEnd=i;
      }
      tail=chunk.subarray(0,lineEnd);
      end=start;
    }
    const first=auditRow(tail.toString('utf8'),workId);
    if(first)found.push(first);
    return found.reverse();
  }finally{closeSync(fd);}
}

function pathTarget(path:string,policy:PermissionPolicy) {
  const target=resolvePermissionPath(path,policy);
  if(!target)return;
  const {requested,destination}=target,root=parse(requested).root;
  const leaf=requested.slice(root.length).replace(process.platform==='win32'?/[\\/]+$/:/\/+$/,'');
  return {path:destination,stat:lstatSync(root+leaf,{throwIfNoEntry:false})};
}

function fileBytes(path:string,stat:Stats|undefined) {
  if(!stat?.isFile()||stat.nlink!==1)return refusal('not-regular-file');
  if(stat.size>MAX_FILE)return refusal('file-too-large');
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    if(!sameFile(stat,fstatSync(fd)))return refusal('path-changed');
    const bytes=Buffer.alloc(stat.size+1);
    let size=0;
    while(size<bytes.length){
      const count=readSync(fd,bytes,size,bytes.length-size,null);
      if(!count)break;
      size+=count;
    }
    if(size!==stat.size||!sameFile(stat,fstatSync(fd)))return refusal('path-changed');
    return bytes.subarray(0,size);
  }finally{closeSync(fd);}
}
function textFile(path:string,stat:Stats|undefined) {
  const bytes=fileBytes(path,stat);
  if(bytes.includes(0))return refusal('binary-file');
  try{return {bytes,text:textDecoder.decode(bytes)};}catch{return refusal('binary-file');}
}
function validContent(content:string) {
  if(content.includes('\0'))return refusal('binary-content');
  if(Buffer.byteLength(content)>MAX_FILE)return refusal('file-too-large');
  return Buffer.from(content);
}

function bytePrefix(value:string,max:number) {
  const raw=Buffer.from(value);
  if(raw.length<=max)return value;
  while((raw[max]!&0xc0)===0x80)max--;
  return raw.subarray(0,max).toString('utf8');
}
function keepWholePlaceholder(prefix:string,value:string) {
  const start=prefix.lastIndexOf('[');
  if(start<0||prefix.endsWith(']'))return prefix;
  const token=/^\[PRIVATE_\d+\]/.exec(value.slice(start))?.[0];
  return token&&start+token.length>prefix.length?prefix.slice(0,start):prefix;
}

function walk(root:string,visit:(path:string,kind:'file'|'dir')=>boolean,canEnter:(path:string)=>boolean,recursive:boolean) {
  const pending=[root];
  let count=0;
  while(pending.length){
    const current=pending.pop()!;
    let directory;
    try{directory=opendirSync(current);}
    catch(error){
      const code=errno(error);
      if(current!==root&&(code==='EACCES'||code==='EPERM'||code==='ENOENT'))continue;
      throw error;
    }
    try{
      for(let item=directory.readSync();item;item=directory.readSync()){
        if(++count>MAX_VISITED)return true;
        if(!item.isDirectory()&&!item.isFile())continue;
        const path=join(directory.path,item.name);
        if(!canEnter(path))continue;
        if(!visit(path,item.isDirectory()?'dir':'file'))return true;
        if(recursive&&item.isDirectory())pending.push(path);
      }
    }finally{directory.closeSync();}
  }
  return false;
}

function matchingLines(text:string,pattern:RegExp|string,limit:number,caseSensitive:boolean) {
  const matches:{line:number;text:string}[]=[];
  let line=0;
  for(const value of text.split(/\r?\n/)){
    line++;
    const hit=typeof pattern==='string'?(caseSensitive?value:value.toLowerCase()).includes(pattern):pattern.test(value);
    if(hit)matches.push({line,text:value.slice(0,300)});
    if(matches.length===limit)break;
  }
  return matches;
}
// The same scanner runs with a deadline when a model supplies a regular expression.
const regexSearch=new Script('('+matchingLines.toString()+')(text,pattern,limit,true)');

function search(path:string,stat:Stats,args:{query:string;regex?:boolean;caseSensitive?:boolean;maxMatches?:number},
    canEnter:(path:string)=>boolean) {
  const limit=args.maxMatches??50;
  let pattern:RegExp|string=args.caseSensitive?args.query:args.query.toLowerCase();
  if(args.regex){
    try{pattern=new RegExp(args.query,args.caseSensitive?'u':'iu');}
    catch{return refusal('invalid-regex');}
  }
  const regexContext=pattern instanceof RegExp?createContext({pattern}):undefined;
  let regexBudget=500;
  const matches:{path:string;line:number;text:string}[]=[];
  let scanned=0;
  const scan=(file:string,info:Stats|undefined)=>{
    if(!info?.isFile()||info.nlink!==1||info.size>MAX_FILE)return true;
    if(scanned+info.size>MAX_SCANNED)return false;
    scanned+=info.size;
    let text:string;
    try{text=textFile(file,info).text;}
    catch(error){if(stat.isDirectory()||(error as Error).message==='binary-file')return true;throw error;}
    const remaining=limit-matches.length+1;
    let found:ReturnType<typeof matchingLines>;
    if(regexContext){
      const timeLeft=Math.floor(regexBudget);
      if(timeLeft<1)return refusal('regex-timeout');
      Object.assign(regexContext,{text,limit:remaining});
      const started=performance.now();
      try{found=regexSearch.runInContext(regexContext,{timeout:Math.min(100,timeLeft)});}
      catch(error){if(errno(error)==='ERR_SCRIPT_EXECUTION_TIMEOUT')return refusal('regex-timeout');throw error;}
      finally{regexBudget-=performance.now()-started;}
    }else found=matchingLines(text,pattern,remaining,args.caseSensitive===true);
    for(const match of found)matches.push({path:file,...match});
    return matches.length<=limit;
  };
  const truncated=stat.isDirectory()?walk(path,(file,kind)=>{
    if(kind==='dir')return true;
    let info:Stats|undefined;
    try{info=lstatSync(file,{throwIfNoEntry:false});}
    catch(error){
      const code=errno(error);
      if(code==='EACCES'||code==='EPERM'||code==='EBUSY'||code==='ENOENT')return true;
      throw error;
    }
    return scan(file,info);
  },file=>parse(file).base.toLowerCase()!=='.git'&&canEnter(file),true):!scan(path,stat);
  return {ok:true,path,matches:matches.slice(0,limit),truncated};
}

function backupLocation(stateDirectory:string,path:string) {
  const date=join(stateDirectory,'machine-backups',new Date().toISOString().slice(0,10));
  mkdirSync(date,{recursive:true});
  const slot=mkdtempSync(join(date,Date.now()+'-'));
  const {root}=parse(path),drive=root.replace(/[\\/:]+/g,'-').replace(/^-|-$/g,'')||'root';
  const backup=join(slot,drive,path.slice(root.length));
  mkdirSync(dirname(backup),{recursive:true});
  return backup;
}

function replaceFile(path:string,content:Buffer,stat:Stats) {
  const temp=join(dirname(path),'.mira-write-'+randomUUID()+'.tmp');
  const fd=openSync(temp,'wx',stat.mode);
  try{
    try{
      writeFileSync(fd,content,{flush:true});
      fchmodSync(fd,stat.mode);
    }finally{closeSync(fd);}
    if(!sameFile(stat,lstatSync(path)))return refusal('path-changed');
    renameSync(temp,path);
  }finally{
    try{unlinkSync(temp);}catch(error){if(errno(error)!=='ENOENT')throw error;}
  }
}

function deletionTree(path:string,policy:PermissionPolicy) {
  const tree:{path:string;stat:Stats}[]=[];
  const pending=[path];
  while(pending.length){
    const target=pending.pop()!;
    if(tree.length>=MAX_VISITED)return refusal('delete-too-many-entries');
    if(classifyWrite(target,'delete',policy).tier==='L3')return refusal('delete-protected-entry');
    const stat=lstatSync(target);
    if(!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1))return refusal('delete-unsupported-entry');
    tree.push({path:target,stat});
    if(stat.isDirectory()){
      const dir=opendirSync(target);
      try{for(let item=dir.readSync();item;item=dir.readSync()){
        if(pending.length+tree.length>=MAX_VISITED)return refusal('delete-too-many-entries');
        pending.push(join(target,item.name));
      }}
      finally{dir.closeSync();}
    }
  }
  return tree;
}

function verifyCopy(source:string,backup:string,stat:Stats) {
  const sourceFd=openSync(source,'r');
  try{
    const backupFd=openSync(backup,'r');
    try{
      if(!sameFile(stat,fstatSync(sourceFd))||fstatSync(backupFd).size!==stat.size)return refusal('backup-verification-failed');
      const left=Buffer.alloc(65536),right=Buffer.alloc(left.length);
      for(let at=0;at<stat.size;){
        const len=Math.min(left.length,stat.size-at);
        const a=readSync(sourceFd,left,0,len,at),b=readSync(backupFd,right,0,len,at);
        if(!a||a!==b||!left.subarray(0,a).equals(right.subarray(0,b)))return refusal('backup-verification-failed');
      at+=a;
      }
      if(!sameFile(stat,fstatSync(sourceFd)))return refusal('path-changed');
    }finally{closeSync(backupFd);}
  }finally{closeSync(sourceFd);}
}

function moveToBackup(path:string,backup:string,tree:ReturnType<typeof deletionTree>) {
  for(const item of tree)if(!sameFile(item.stat,lstatSync(item.path)))return refusal('path-changed');
  try{renameSync(path,backup);}
  catch(error){
    if(errno(error)!=='EXDEV')throw error;
    for(const item of tree){
      const target=join(backup,relative(path,item.path));
      if(item.stat.isDirectory())mkdirSync(target,{mode:item.stat.mode});
      else{
        copyFileSync(item.path,target,constants.COPYFILE_EXCL);
        verifyCopy(item.path,target,item.stat);
      }
    }
    for(const item of tree)if(!sameFile(item.stat,lstatSync(item.path)))return refusal('path-changed');
    for(const item of [...tree].reverse()){
      if(item.stat.isDirectory())rmdirSync(item.path);
      else unlinkSync(item.path);
    }
  }
  if(lstatSync(path,{throwIfNoEntry:false})||!lstatSync(backup,{throwIfNoEntry:false}))return refusal('backup-move-unverified');
}

function maskStrings(value:unknown,mask:(text:string)=>string):unknown {
  if(typeof value==='string')return mask(value);
  if(Array.isArray(value))return value.map(item=>maskStrings(item,mask));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,maskStrings(item,mask)]));
  return value;
}

type Result={ok:boolean;error?:string;backupPath?:string;aborted?:boolean;timedOut?:boolean;[key:string]:unknown};
type Attempt={
  check:(classification:PermissionDecision,kind?:ToolKind)=>EffectiveDecision;
  target:(path:string)=>void; backup:(path:string)=>void;
};

export function machineToolsExtension(o:MachineToolsOptions) {
  const stateDirectory=resolve(o.stateDirectory);
  const policy={...o.policy,protectedPaths:[...(o.policy.protectedPaths??[]),stateDirectory]};
  // State holds private journals and copies of user files, and is never a model-facing read root.
  const readPolicy={...policy,extraDeniedPaths:[...(policy.extraDeniedPaths??[]),...policy.protectedPaths]};
  const canRead=(path:string)=>classifyRead(path,readPolicy).tier==='L0';
  const auditFile=join(stateDirectory,auditName);
  const execute=o.execute??executeWorkspaceCommand;
  const path=Type.String({minLength:1});
  const strict={additionalProperties:false};
  const decisionFor=(tier:Tier,mode:PermissionMode,kind:ToolKind)=>effectiveDecision(tier,mode,{mainIsLocal:o.mainIsLocal,kind});

  async function audited(tool:ToolName,kind:ToolKind,target:string,operation:(attempt:Attempt)=>Result|Promise<Result>,cwd?:string,signal?:AbortSignal) {
    o.guard();
    const mode=o.getMode();
    let entry:PermissionAuditEntry|undefined,auditFd:number|undefined,backupPath:string|undefined;
    let result:Result;
    try{
      result=await operation({
        check(classification,action=kind){
          const {tier,reason}=classification,decision=decisionFor(tier,mode,action);
          entry={at:new Date().toISOString(),workId:o.workId,tool,tier,decision,mode,target,...(cwd!==undefined?{cwd}:{}),outcome:'error',reason};
          if(auditFd===undefined){
            const existing=lstatSync(auditFile,{throwIfNoEntry:false});
            if(existing&&(!existing.isFile()||existing.nlink!==1))return refusal('audit-unavailable');
            auditFd=openSync(auditFile,constants.O_WRONLY|constants.O_CREAT|constants.O_APPEND|(constants.O_NOFOLLOW??0),0o600);
          }
          if(decision==='deny')return refusal('permission-denied');
          return decision;
        },
        target(path){target=path;if(entry)entry.target=path;},
        backup(path){backupPath=path;},
      });
    }catch(error){
      const aborted=signal?.aborted&&error===signal.reason;
      const message=aborted?'aborted':error instanceof Error?error.message:String(error);
      const code=aborted?'aborted':errno(error)??message.split(': ',1)[0]!;
      result={ok:false,error:code,...(code===message?{}:{message}),...(kind==='command'?{command:target,cwd}:{path:target}),
        ...(entry?{reason:entry.reason}:{}),...(backupPath?{backupPath}:{})};
    }
    if(auditFd!==undefined){
      const outcome=result.ok?'success':result.timedOut||result.error==='timeout'?'timeout':
        result.aborted||result.error==='aborted'?'aborted':
        result.error==='permission-denied'||result.error==='denied'?'denied':
        result.error==='approval-unavailable'?'approval-unavailable':'error';
      try{writeFileSync(auditFd,JSON.stringify({...entry,outcome,...(backupPath?{backupPath}:{})})+'\n');}
      finally{closeSync(auditFd);}
    }
    const masked=(value:Result)=>o.maskText?maskStrings(value,o.maskText) as Result:value;
    const output=masked(result);
    if(tool==='read_path'&&typeof output.text==='string'&&Buffer.byteLength(output.text)>PAGE_BYTES){
      const prefix=keepWholePlaceholder(bytePrefix(output.text,PAGE_BYTES),output.text);
      const lastBreak=prefix.lastIndexOf('\n');
      if(lastBreak<0){
        output.text=prefix;output.lineTruncated=true;
      }else{
        const completeLines=prefix.slice(0,lastBreak);
        output.text=completeLines;
        output.endLine=Number(output.startLine)+completeLines.split('\n').length-1;
        output.nextStartLine=Number(output.endLine)+1;
      }
    }
    if(tool==='search_paths'&&Array.isArray(output.matches))for(const match of output.matches){
      match.text=keepWholePlaceholder(match.text.slice(0,300),match.text);
    }
    let json=JSON.stringify(output);
    if(tool==='search_paths'&&Buffer.byteLength(json)>SEARCH_BYTES){
      if(Array.isArray(output.matches)){
        output.truncated=true;
        const matches=output.matches,room=SEARCH_BYTES-Buffer.byteLength(JSON.stringify({...output,matches:[]}));
        let size=0,count=0;
        for(const match of matches){
          size+=Buffer.byteLength(JSON.stringify(match))+(count?1:0);
          if(size>room)break;
          count++;
        }
        output.matches=matches.slice(0,count);
        json=JSON.stringify(output);
      }
      if(Buffer.byteLength(json)>SEARCH_BYTES)json=JSON.stringify(masked({ok:false,error:'search-output-too-large'}));
    }
    return {output:[{type:'text' as const,text:json}]};
  }

  async function approve(request:Omit<ApprovalRequest,'workId'>) {
    if(!o.approvalGate)return refusal('approval-unavailable');
    const outcome=await o.approvalGate.request({workId:o.workId,...request});
    if(outcome!=='approved')return refusal(outcome);
    if(request.signal?.aborted)return refusal('aborted');
    o.guard();
  }

  function readable(input:string,attempt:Attempt) {
    attempt.check(classifyRead(input,readPolicy));
    const target=pathTarget(input,readPolicy);
    if(!target?.stat)return refusal('path-not-found');
    attempt.target(target.path);
    return {path:target.path,stat:target.stat};
  }

  async function write(input:string,attempt:Attempt,signal:AbortSignal|undefined,data:{content:string}|{edits:Replacement[]}) {
    const target=pathTarget(input,policy);
    const op:WriteOp='edits' in data||target?.stat?'modify':'create';
    const classification=classifyWrite(input,op,policy),decision=attempt.check(classification);
    if(!target)return refusal('invalid-path');
    attempt.target(target.path);
    const original=op==='modify'?textFile(target.path,target.stat):undefined;
    const content=validContent('edits' in data?applyReplacements(original!.text,data.edits,target.path):data.content);
    if(decision==='ask'){
      const detail='edits' in data?`精確替換 ${data.edits.length} 處`:op;
      await approve({kind:'machine-write',title:'允許這次檔案寫入？',
        ...describeWriteApproval({targetPath:target.path,category:classification.category,op,editsCount:'edits' in data?data.edits.length:undefined}),
        detail:`${classification.reason}\n${target.path}\n${detail}`,scopeKey:'machine-write:'+target.path,signal});
      const current=pathTarget(input,policy);
      if(!current||pathKey(current.path)!==pathKey(target.path)||
        (target.stat?(!current.stat||!sameFile(target.stat,current.stat)||!fileBytes(current.path,current.stat).equals(original!.bytes)):current.stat))
        return refusal('path-changed');
      if(decisionFor(classifyWrite(input,op,policy).tier,o.getMode(),'write')==='deny')return refusal('permission-denied');
    }
    if(!original){
      mkdirSync(dirname(target.path),{recursive:true});
      writeFileSync(target.path,content,{flag:'wx',flush:true});
      return {ok:true,path:target.path,op};
    }
    const backupPath=backupLocation(stateDirectory,target.path);
    writeFileSync(backupPath,original.bytes,{flag:'wx',flush:true,mode:0o600});
    attempt.backup(backupPath);
    replaceFile(target.path,content,target.stat!);
    return {ok:true,path:target.path,...('edits' in data?{edits:data.edits.length}:{op}),backupPath};
  }

  return defineExtension({name:'mira-machine-tools',tools:[
    defineTool({
      name:'read_path',description:'Read a page of UTF-8 lines from a machine path.',replay:'safe',executionMode:'sequential',
      parameters:Type.Object({path,startLine:Type.Optional(Type.Integer({minimum:1})),
        maxLines:Type.Optional(Type.Integer({minimum:1,maximum:500}))},strict),
      execute(args){
        return audited('read_path','read',args.path,attempt=>{
          const {path,stat}=readable(args.path,attempt);
          const {text:content}=textFile(path,stat),lines=content.split('\n');
          const startLine=args.startLine??1;
          let shown=Math.max(0,Math.min(args.maxLines??200,lines.length-startLine+1));
          let text=lines.slice(startLine-1,startLine-1+shown).join('\n');
          while(Buffer.byteLength(text)>PAGE_BYTES&&shown>1){
            shown=Math.floor(shown/2);
            text=lines.slice(startLine-1,startLine-1+shown).join('\n');
          }
          const clipped=bytePrefix(text,PAGE_BYTES),endLine=startLine+shown-1;
          return {ok:true,path,totalLines:lines.length,startLine,...(shown>0?{endLine}:{}),text:clipped,...(clipped!==text?{lineTruncated:true}:{}),
            ...(endLine<lines.length?{nextStartLine:endLine+1}:{})};
        });
      },
    }),
    defineTool({
      name:'list_path',description:'List readable files and folders under a machine path.',replay:'safe',executionMode:'sequential',
      parameters:Type.Object({path,recursive:Type.Optional(Type.Boolean()),
        maxEntries:Type.Optional(Type.Integer({minimum:1,maximum:500}))},strict),
      execute(args){
        return audited('list_path','read',args.path,attempt=>{
          const {path,stat}=readable(args.path,attempt);
          if(!stat.isDirectory())return refusal('not-directory');
          const entries:{path:string;kind:'file'|'dir'}[]=[];
          const truncated=walk(path,(entry,kind)=>{
            if(entries.length===(args.maxEntries??200))return false;
            entries.push({path:entry,kind});return true;
          },canRead,args.recursive===true);
          return {ok:true,path,entries,truncated};
        });
      },
    }),
    defineTool({
      name:'search_paths',description:'Find matching lines in a readable file or folder.',replay:'safe',executionMode:'sequential',
      parameters:Type.Object({path,query:Type.String({minLength:1,maxLength:256,pattern:'^[^\\u0000\\r\\n]+(?![\\s\\S])'}),
        regex:Type.Optional(Type.Boolean()),caseSensitive:Type.Optional(Type.Boolean()),
        maxMatches:Type.Optional(Type.Integer({minimum:1,maximum:200}))},strict),
      execute(args){
        return audited('search_paths','read',args.path,attempt=>{
          const {path,stat}=readable(args.path,attempt);
          if(!stat.isDirectory()&&!stat.isFile())return refusal('not-file-or-directory');
          if(stat.isFile()&&stat.nlink!==1)return refusal('not-regular-file');
          return search(path,stat,args,canRead);
        });
      },
    }),
    defineTool({
      name:'write_path',description:'Create or replace a UTF-8 file. The host keeps a backup before replacement.',
      replay:'unsafe',executionMode:'sequential',parameters:Type.Object({path,content:Type.String({maxLength:MAX_FILE})},strict),
      execute:(args,_api,context)=>audited('write_path','write',args.path,attempt=>write(args.path,attempt,context.abortSignal,args)),
    }),
    defineTool({
      name:'edit_path',description:'Apply exact replacements to a UTF-8 file and keep a backup.',replay:'unsafe',executionMode:'sequential',
      parameters:Type.Object({path,edits:Type.Array(Type.Object({find:Type.String({minLength:1}),replace:Type.String()},strict),
        {minItems:1,maxItems:128})},strict),
      execute:(args,_api,context)=>audited('edit_path','write',args.path,attempt=>write(args.path,attempt,context.abortSignal,args)),
    }),
    defineTool({
      name:'delete_path',description:'Move a file or folder into the host backup area.',replay:'unsafe',executionMode:'sequential',
      parameters:Type.Object({path},strict),
      execute(args,_api,context){
        return audited('delete_path','write',args.path,async attempt=>{
          const classification=classifyWrite(args.path,'delete',policy),decision=attempt.check(classification);
          const target=pathTarget(args.path,policy);
          if(!target?.stat)return refusal('path-not-found');
          attempt.target(target.path);
          if((!target.stat.isDirectory()&&!target.stat.isFile())||target.path===parse(target.path).root)
            return refusal('delete-unsupported-entry');
          const state=resolvePermissionPath(stateDirectory,policy)?.destination??stateDirectory;
          const nested=relative(target.path,state);
          if(!nested||(!isAbsolute(nested)&&nested!=='..'&&!nested.startsWith('..'+sep)))return refusal('delete-protected-entry');
          if(decision==='ask'){
            await approve({kind:'machine-delete',title:'允許把這個項目移到備份？',
              ...describeDeleteApproval({targetPath:target.path,category:classification.category}),
              detail:`${classification.reason}\n${target.path}`,signal:context.abortSignal});
            const current=pathTarget(args.path,policy);
            if(!current?.stat||pathKey(current.path)!==pathKey(target.path)||!sameFile(target.stat,current.stat))return refusal('path-changed');
            if(decisionFor(classifyWrite(args.path,'delete',policy).tier,o.getMode(),'write')==='deny')return refusal('permission-denied');
          }
          const tree=deletionTree(target.path,policy);
          const backupPath=backupLocation(stateDirectory,target.path);
          attempt.backup(backupPath);
          moveToBackup(target.path,backupPath,tree);
          return {ok:true,path:target.path,backupPath};
        });
      },
    }),
    defineTool({
      name:'run_command',description:'Run a shell command in a readable machine folder under host permissions.',
      replay:'unsafe',executionMode:'sequential',
      parameters:Type.Object({command:Type.String({minLength:1,maxLength:2000}),
        cwd:Type.Optional(path),timeoutMs:Type.Optional(Type.Integer({minimum:1000,maximum:60000}))},strict),
      execute(args,_api,context){
        const input=args.cwd??o.defaultCwd;
        return audited('run_command','command',args.command,async attempt=>{
          attempt.check(classifyRead(input,readPolicy),'read');
          const cwd=pathTarget(input,readPolicy);
          if(!cwd?.stat?.isDirectory())return refusal('invalid-cwd');
          const classification=classifyCommand(args.command,cwd.path,{...readPolicy,mainIsLocal:o.mainIsLocal});
          const decision=attempt.check(classification);
          if(decision==='ask'){
            if(!o.approvalGate)return refusal('approval-unavailable');
            const summary=await judgeCommand({command:args.command,cwd:cwd.path,classification,mainIsLocal:o.mainIsLocal,
              askCloud:o.judgeCommand,key:'cmd-judge:'+o.workId+':'+randomUUID(),signal:context.abortSignal});
            if(context.abortSignal?.aborted)return refusal('aborted');
            o.guard();
            await approve({kind:'machine-command',title:'允許執行這次指令？',...summary,
              detail:`${classification.reason}\n${args.command}\n工作目錄：${cwd.path}`,signal:context.abortSignal});
            const current=pathTarget(input,readPolicy);
            if(!current?.stat?.isDirectory()||pathKey(current.path)!==pathKey(cwd.path)||
              current.stat.dev!==cwd.stat.dev||current.stat.ino!==cwd.stat.ino)return refusal('path-changed');
            if(!canRead(input)||decisionFor(classifyCommand(args.command,cwd.path,{...readPolicy,mainIsLocal:o.mainIsLocal}).tier,
              o.getMode(),'command')==='deny')return refusal('permission-denied');
          }
          return execute({command:args.command,cwd:cwd.path,timeoutMs:args.timeoutMs,signal:context.abortSignal});
        },input,context.abortSignal);
      },
    }),
  ]});
}
