import fs from 'node:fs';
import path from 'node:path';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

/** Limits for one PDF conversion. Every value is optional in the profile; these are the defaults. */
export type DocumentLimits={maxSourceBytes:number;maxTotalPages:number;maxSelectedPages:number;maxOutputBytes:number;maxOutputFiles:number;
  maxImagePixels:number;threads:number;wallSeconds:number;maxProcesses:number;maxMemoryBytes:number;maxWorkspaceBytes:number};
export const defaultDocumentLimits:DocumentLimits={maxSourceBytes:8*1024*1024,maxTotalPages:512,maxSelectedPages:8,maxOutputBytes:32*1024*1024,
  maxOutputFiles:64,maxImagePixels:16_000_000,threads:4,wallSeconds:600,maxProcesses:8,maxMemoryBytes:6*1024**3,maxWorkspaceBytes:64*1024*1024};
export type DocumentRunnerConfig={directory:string;python:string;converter:string;hub:string;limits:DocumentLimits;
  maxLogBytes:number;stopGraceMs:number;maxPathChars:number};
/** Written next to each conversion this version starts. Conversions from earlier versions have no such file. */
export type DocumentInfo={id:string;workId:string;rootRequestId:string;uploadId:string;sourceName:string;sourceSha256:string;pages:number[];
  attempt:number;startedAt:string};
export type DocumentState='running'|'done'|'failed'|'cancelled'|'interrupted';
type Live={child:ChildProcessWithoutNullStreams;done:Promise<void>;finish:()=>void;timers:ReturnType<typeof setTimeout>[]};
/** Child processes of the host, shared by every runner of one project so that a later request still sees a running conversion. */
export type DocumentProcesses=Map<string,Live>;

const scripts=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','..','..','scripts','document');
export const documentDirectoryName=(id:string)=>{if(!/^document-[a-f0-9]{64}$/.test(id))throw Error('document-id-invalid');return id.slice(9,29);};
const readJson=(file:string)=>{try{return JSON.parse(fs.readFileSync(file,'utf8')) as Record<string,unknown>;}catch{return undefined;}};

/** Runs the local Docling converter for one PDF at a time per project, in a Windows Job (memory, process and time caps). */
export class DocumentRunner{
  private readonly own=new Set<string>();
  private readonly config:DocumentRunnerConfig;
  private readonly live:DocumentProcesses;
  private readonly maxConcurrent:number;
  constructor(config:DocumentRunnerConfig,live:DocumentProcesses,maxConcurrent=1){this.config=config;this.live=live;this.maxConcurrent=maxConcurrent;}
  operations(){return path.join(this.config.directory,'operations');}
  directoryOf(id:string){return path.join(this.operations(),documentDirectoryName(id));}
  info(id:string):DocumentInfo|undefined{return readJson(path.join(this.directoryOf(id),'document.json')) as DocumentInfo|undefined;}
  /** Documents this version started for one conversation. */
  list(workId:string):DocumentInfo[]{
    let names:string[];try{names=fs.readdirSync(this.operations());}catch{return [];}
    return names.filter(name=>/^[a-f0-9]{20}$/.test(name)).flatMap(name=>{
      const info=readJson(path.join(this.operations(),name,'document.json')) as DocumentInfo|undefined;return info?.workId===workId?[info]:[];})
      .sort((a,b)=>a.startedAt<b.startedAt?-1:a.startedAt>b.startedAt?1:0);
  }
  state(id:string):DocumentState{
    if(this.live.has(id))return 'running';
    const dir=this.directoryOf(id),result=readJson(path.join(dir,'supervisor-result.json'));
    if(result?.pipelineComplete===true&&result.rootExit===0&&fs.existsSync(path.join(dir,'pipeline-result.json')))return 'done';
    if(fs.existsSync(path.join(dir,'cancelled.json')))return 'cancelled';
    return result||fs.existsSync(path.join(dir,'outer-result.json'))?'failed':'interrupted';
  }
  /** Conversions of this project that are running now. */
  running(workId?:string):string[]{return [...this.live.keys()].filter(id=>workId===undefined||this.info(id)?.workId===workId);}
  idFor(workId:string,uploadId:string,sourceSha256:string,pages:number[],attempt:number){
    return 'document-'+createHash('sha256').update(JSON.stringify([workId,uploadId,sourceSha256,pages,attempt])).digest('hex');
  }
  /** Starts the conversion, or returns the one already started for the same request. Errors name what is missing. */
  start(input:{workId:string;rootRequestId:string;uploadId:string;sourceSha256:string;pages:number[];attempt:number;
    read:()=>{name:string;bytes:Buffer}}):{id:string;state:DocumentState}{
    const limits=this.config.limits,pages=input.pages;
    if(!Array.isArray(pages)||!pages.length||pages.length>limits.maxSelectedPages||
      pages.some((page,i)=>!Number.isSafeInteger(page)||page<1||page>limits.maxTotalPages||i>0&&page!==pages[i-1]!+1))throw Error('unsupported-document-page-selection');
    const id=this.idFor(input.workId,input.uploadId,input.sourceSha256,pages,input.attempt),dir=this.directoryOf(id);
    if(this.info(id)||this.live.has(id))return {id,state:this.state(id)};
    if(process.platform!=='win32')throw Error('document-converter-windows-only');
    for(const [name,file] of [['python',this.config.python],['converter',this.config.converter],['cache',this.config.hub]] as const)
      if(!file||!fs.existsSync(file))throw Error('document-'+name+'-not-found');
    if(this.live.size>=this.maxConcurrent)throw Error('document-converter-busy');
    if(dir.length+128>this.config.maxPathChars)throw Error('document-state-path-too-long');
    const source=input.read();
    if(!Buffer.isBuffer(source.bytes)||source.bytes.length<1||source.bytes.length>limits.maxSourceBytes)throw Error('document-source-too-large');
    if(!source.name||source.name.length>240||/[\\/\u0000-\u001f\u007f-\u009f]/.test(source.name))throw Error('document-source-name-invalid');
    fs.mkdirSync(dir,{recursive:true});const root=fs.realpathSync.native(dir);
    fs.writeFileSync(path.join(root,'source.pdf'),source.bytes,{flag:'wx'});
    const nonce=randomUUID();
    const request={schema:'mira-document-pipeline-v1',operation:id,nonce,root,
      source:{path:path.join(root,'source.pdf'),sha256:createHash('sha256').update(source.bytes).digest('hex'),bytes:source.bytes.length,originalName:source.name},
      pages,profile:limits,tool:{python:this.config.python,wrapper:this.config.converter,doclingVersion:'2.133.0'},cache:{hub:this.config.hub,formula:false}};
    fs.writeFileSync(path.join(root,'request.json'),JSON.stringify(request),{flag:'wx'});
    const info:DocumentInfo={id,workId:input.workId,rootRequestId:input.rootRequestId,uploadId:input.uploadId,sourceName:source.name,
      sourceSha256:input.sourceSha256,pages,attempt:input.attempt,startedAt:new Date().toISOString()};
    fs.writeFileSync(path.join(root,'document.json'),JSON.stringify(info),{flag:'wx'});
    try{this.spawn(id,root,nonce);}
    catch(error){
      for(const file of ['document.json','request.json','source.pdf'])fs.unlinkSync(path.join(root,file));
      throw error;
    }
    return {id,state:'running'};
  }
  private spawn(id:string,dir:string,nonce:string):void{
    const system=process.env.SystemRoot;if(!system)throw Error('document-system-root-missing');
    const stdoutPath=path.join(dir,'supervisor.stdout.log'),stderrPath=path.join(dir,'supervisor.stderr.log');
    const stdout=fs.openSync(stdoutPath,'wx');let stderr:number|undefined;
    let child:ChildProcessWithoutNullStreams;
    try{
      stderr=fs.openSync(stderrPath,'wx');
      child=spawn(this.config.python,['-B','-X','utf8',path.join(scripts,'document_supervisor.py'),path.join(dir,'request.json')],{windowsHide:true,cwd:dir,
      stdio:['pipe','pipe','pipe'],env:{SystemRoot:system,WINDIR:system,PYTHONIOENCODING:'utf-8',PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1',PYTHONNOUSERSITE:'1'}});
    }catch(error){
      fs.closeSync(stdout);fs.unlinkSync(stdoutPath);
      if(stderr!==undefined){fs.closeSync(stderr);fs.unlinkSync(stderrPath);}
      throw error;
    }
    let finish!:()=>void;const done=new Promise<void>(resolve=>{finish=resolve;});
    const live:Live={child,done,finish,timers:[]};this.live.set(id,live);this.own.add(id);
    const files={stdout,stderr},counts={stdout:0,stderr:0};
    let finished=false;
    child.stdin.on('error',()=>{});
    for(const stream of ['stdout','stderr'] as const)child[stream].on('data',(data:Buffer)=>{
      if(finished)return;
      try{const room=this.config.maxLogBytes-counts[stream];if(room>0)fs.writeSync(files[stream],data.subarray(0,room));counts[stream]+=data.length;
        if(counts[stream]>this.config.maxLogBytes)this.stop(id,nonce,live);}catch{this.stop(id,nonce,live);}
    });
    const cleanup=(result:object)=>{
      if(finished)return;
      finished=true;
      for(const timer of live.timers)clearTimeout(timer);
      for(const fd of Object.values(files)){try{fs.closeSync(fd);}catch{/* Already closed. */}}
      try{fs.writeFileSync(path.join(dir,'outer-result.json'),JSON.stringify(result));}catch{/* The state is read from supervisor-result.json first. */}
      this.live.delete(id);this.own.delete(id);live.finish();
    };
    child.once('error',error=>cleanup({error:error.message.slice(0,1000)}));
    child.once('close',(code,signal)=>cleanup({code,signal}));
    live.timers.push(setTimeout(()=>this.stop(id,nonce,live),this.config.limits.wallSeconds*1000+this.config.stopGraceMs));
  }
  /** Asks the supervisor to stop its Job; kills the supervisor only if it does not answer in time. */
  private stop(id:string,nonce:string,live:Live):void{
    if(!live.child.stdin.destroyed&&!live.child.stdin.writableEnded)live.child.stdin.end(JSON.stringify({action:'cancel',operation:id,nonce})+'\n');
    if(live.timers.length<2)live.timers.push(setTimeout(()=>{live.child.stdin.destroy();try{live.child.kill();}catch{/* Already gone. */}},this.config.stopGraceMs));
  }
  async wait(id:string):Promise<DocumentState>{await this.live.get(id)?.done;return this.state(id);}
  cancel(id:string):DocumentState{
    const live=this.live.get(id);
    if(live){const request=readJson(path.join(this.directoryOf(id),'request.json'));
      fs.writeFileSync(path.join(this.directoryOf(id),'cancelled.json'),'{}');this.stop(id,String(request?.nonce),live);}
    return this.state(id);
  }
  /** Stops what this runner started and waits a bounded time for the supervisors to confirm. */
  async close():Promise<void>{
    const mine=[...this.own].map(id=>[id,this.live.get(id)] as const).filter(([,live])=>live);
    for(const [id] of mine)this.cancel(id);
    if(mine.length){let timer:ReturnType<typeof setTimeout>|undefined;
      try{await Promise.race([Promise.allSettled(mine.map(([,live])=>live!.done)),new Promise<void>(resolve=>{timer=setTimeout(resolve,this.config.stopGraceMs*2);})]);}
      finally{if(timer)clearTimeout(timer);}}
    this.own.clear();
  }
}
