import {mkdirSync,writeFileSync,lstatSync,fstatSync,openSync,readSync,closeSync,mkdtempSync,opendirSync,realpathSync,rmSync} from 'node:fs';
import {resolve,join,dirname,isAbsolute,extname,sep,relative} from 'node:path';
import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {artifactPath,readArtifactFile,artifactBytesHash,ensureParentDirectories,writeArtifactFile} from './artifact-file.ts';
import {applyReplacements,type Replacement} from './exact-edits.ts';
import {buildLineDiff,type LineDiff} from './line-diff.ts';
import {validateWriteHooks,matchingWriteHooks,type WriteHookProfile} from './write-hooks.ts';
import {runCheck,adaptiveCheckDeadline,CHECK_TIMEOUT_CEILING_MS,type CheckProfile,type CheckResult} from './verification-process.ts';
import {MainJournal,digest} from '../main/main-journal.ts';
import type {WorkAuthority,Binding} from '../main/work-authority.ts';
import {validateImageFilename,matchesMagicBytes,imageMimeForExtension} from '../web/image-fetch.ts';

export type WorkspaceFilePolicy={readableRoots:string[];writableRoots:string[];allowedExtensions:string[];excludedPaths:string[];maxFiles:number};
export type WorkspaceScope={root:string;files:string[];writablePaths:string[];
  execution:'trusted-local';checks:CheckProfile[];writeHooks?:WriteHookProfile[];filePolicy?:WorkspaceFilePolicy};
/** One file a write puts on disk. binary: bytes no reviewer can read (host document images). */
export type PlannedFile={path:string;bytes:Buffer;binary?:boolean};
export type ReviewChange={path:string;beforeHash:string|null;afterHash:string;before?:string|null;after?:string;omitted?:'binary'|'before-too-large'};
export type WriteReviewInput={changes:ReviewChange[];checks:string[];note?:string;sources?:string[];drafter:string;
  /** Current hash of a workspace path (null when absent), for matching earlier review receipts. */
  currentHash:(path:string)=>string|null;signal?:AbortSignal};
export type WriteReviewOutcome={ok:true;review?:Record<string,unknown>}|{ok:false;review:Record<string,unknown>};
export type WriteReview=(input:WriteReviewInput)=>Promise<WriteReviewOutcome>;
/** Where a write starts from: 'read' compares each file with what Main last read; a map gives the expected content
 * hash per path (null: the file must not exist), as for files an agent produced from its own copy. */
export type WriteBase='read'|Readonly<Record<string,string|null>>;
type WriteRecord={binding:Binding;at:number;drafter:string;requestId?:string;
  files:{path:string;sha256:string;byteLength:number;created:boolean;backup:string|null;backupSha256?:string|null;backupByteLength?:number;binary?:true}[];review:Record<string,unknown>|null};
type OldPublication={id:string;root:string;binding:Binding;state:string;changes:{path:string;content?:string;binary?:{sha256:string;byteLength:number}}[]};

const json=(value:unknown)=>({output:[{type:'text' as const,text:JSON.stringify(value)}]});
const pathKey=(path:string)=>process.platform==='win32'?path.toLowerCase():path;
const HIDDEN=/^(?:node_modules|vendor|credentials?(?:[.-].*)?|secrets?(?:[.-].*)?|id_rsa|id_ed25519)$/i;
const MAX_TEXT_BYTES=1024*1024,MAX_WRITE_BYTES=8*1024*1024,MAX_COPY_BYTES=16*1024*1024,MAX_DISCOVERED=1024,MAX_VISITED=16384;
const clip=(text:string,max=4000)=>text.length<=max?text:'[...]\n'+text.slice(-max);

/** Plain workspace file access for Main: read and list anything the profile's folders and extensions allow, and write
 * through one host pipeline (path check, changed-on-disk check, checks on a temporary copy, review, backup, write). */
export class WorkspaceFiles {
  readonly scope:WorkspaceScope;
  private readonly authority:WorkAuthority;
  private readonly journal:MainJournal;
  private readonly binding:Binding;
  private readonly checksDirectory:string;
  private readonly backupDirectory:string;
  private readonly execute:typeof runCheck;
  private readonly staticFiles:string[];
  private readonly privateRoots:string[]=[];
  private review:WriteReview|undefined;
  private seq=0;
  private turn='';
  private consecutiveFailures=0;
  constructor(authority:WorkAuthority,journal:MainJournal,binding:Binding,scope:WorkspaceScope,stateDirectory:string,execute:typeof runCheck=runCheck){
    this.authority=authority;this.journal=journal;this.binding={...binding};this.execute=execute;
    this.checksDirectory=join(stateDirectory,'checks');this.backupDirectory=join(stateDirectory,'.file-history');
    this.scope=structuredClone({...scope,root:resolve(scope.root)});
    const cap=scope.filePolicy?.maxFiles??128;
    if(!Number.isInteger(cap)||cap<1||cap>1024||scope.execution!=='trusted-local'||!scope.files.length||scope.files.length>cap||(!scope.writablePaths.length&&!scope.filePolicy?.writableRoots.length)||
      !scope.checks.length||scope.checks.length>8)throw Error('invalid-workspace-scope');
    const canonical=pathKey;
    if(new Set(scope.files.map(canonical)).size!==scope.files.length||new Set(scope.checks.map(p=>p.id)).size!==scope.checks.length||
      scope.writablePaths.some(p=>!scope.files.includes(p)))throw Error('invalid-workspace-scope');
    for(const path of scope.files)artifactPath(this.scope.root,path);
    for(const p of scope.checks)if(!/^[\w-]{1,80}$/.test(p.id)||!p.description||!isAbsolute(p.executable)||
      !Array.isArray(p.args)||p.args.some(a=>typeof a!=='string'||a.includes('\0'))||
      !Number.isInteger(p.timeoutMs)||p.timeoutMs<100||p.timeoutMs>CHECK_TIMEOUT_CEILING_MS)throw Error('invalid-check-profile');
    if(scope.writeHooks!==undefined)this.scope.writeHooks=validateWriteHooks(scope.writeHooks);
    if(this.scope.filePolicy){
      const p=this.scope.filePolicy;
      if(!Array.isArray(p.readableRoots)||!p.readableRoots.length||!Array.isArray(p.writableRoots)||
        !Array.isArray(p.allowedExtensions)||!p.allowedExtensions.length||!Array.isArray(p.excludedPaths)||
        p.allowedExtensions.some(e=>!/^\.[a-z0-9]+$/.test(e)))throw Error('invalid-workspace-file-policy');
      for(const root of [...p.readableRoots,...p.writableRoots]){
        if(root!=='.')artifactPath(this.scope.root,root+'/workspace-probe.txt');
        if(!lstatSync(resolve(this.scope.root,root)).isDirectory())throw Error('invalid-workspace-file-policy');
      }
      if(p.writableRoots.some(root=>!p.readableRoots.some(read=>this.under(root,read))))throw Error('invalid-workspace-file-policy');
      for(const path of p.excludedPaths)if(typeof path!=='string'||!path||path.startsWith('/')||path.split('/').some(part=>!part||part==='.'||part==='..')||/[\\:\x00-\x1f]/.test(path))throw Error('invalid-workspace-file-policy');
    }
    this.staticFiles=[...scope.files];
    for(const profile of this.scope.checks){
      if(profile.sourceFiles===undefined)continue;
      if(!Array.isArray(profile.sourceFiles)||profile.sourceFiles.length>cap||
        profile.sourceFiles.some(path=>typeof path!=='string')||new Set(profile.sourceFiles.map(canonical)).size!==profile.sourceFiles.length)
        throw Error('invalid-check-source-files');
      for(const path of profile.sourceFiles){
        artifactPath(this.scope.root,path);
        if(!this.staticFiles.includes(path)&&!this.policyAllows(path))throw Error('check-source-outside-policy');
        if(!this.staticFiles.includes(path)){
          if(this.staticFiles.some(existing=>canonical(existing)===canonical(path)))throw Error('duplicate-workspace-path');
          this.staticFiles.push(path);
        }
      }
    }
    if(this.staticFiles.length>cap)throw Error('workspace-file-limit');
    this.protectPrivateRoot(this.backupDirectory);this.protectPrivateRoot(this.checksDirectory);
  }
  /** Host-only private runtime storage fences, including static selections. */
  protectPrivateRoot(root:string):void{this.privateRoots.push(resolve(root));}
  /** The owner request now running; write records name it. */
  beginTurn(requestId:string):void{this.turn=requestId;}
  /** Whether Mira wrote a workspace file while handling this request. */
  wroteDuring(requestId:string):boolean{return this.writeRecords().some(r=>r.record.requestId===requestId);}
  /** The cross-vendor review step of every write (main.ts owns the policy and the reviewer chain). */
  setReview(review:WriteReview):void{this.review=review;}
  /** Fixed check prerequisites must exist and be readable (host configuration check). */
  validateCheckSources():void{
    for(const path of this.scope.checks.flatMap(profile=>profile.sourceFiles??[])){
      if(!this.readable(path))throw this.refusal(path,false);
      if(this.bytesAt(path)===null)throw Error('check-source-missing');
    }
  }
  private isPrivate(path:string):boolean{
    const key=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
    const target=key(resolve(path));
    return this.privateRoots.some(root=>target===key(root)||target.startsWith(key(root)+(process.platform==='win32'?'\\':'/')));
  }
  private under(path:string,root:string):boolean{
    const key=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
    return root==='.'||key(path)===key(root)||key(path).startsWith(key(root)+'/');
  }
  private policyAllows(path:string,write=false):boolean{
    const p=this.scope.filePolicy;
    if(this.isPrivate(resolve(this.scope.root,path)))return false;
    if(!p||!p.allowedExtensions.includes(extname(path).toLowerCase())||
      path.split('/').some(part=>part.startsWith('.')||HIDDEN.test(part))||
      /\.(?:pem|key|p12|pfx)$/i.test(path)||p.excludedPaths.some(excluded=>this.under(path,excluded)))return false;
    return (write?p.writableRoots:p.readableRoots).some(root=>this.under(path,root));
  }
  /** Profile files plus anything under the readable folders with an allowed extension. */
  readable(path:string):boolean{
    if(typeof path!=='string'||this.isPrivate(resolve(this.scope.root,path)))return false;
    return this.listed(this.staticFiles,path)||this.policyAllows(path);
  }
  /** Whether a path is in a list of workspace paths; case-insensitive on Windows, like the folder checks. */
  private listed(list:string[],path:string):boolean{
    if(process.platform!=='win32')return list.includes(path);
    const lower=path.toLowerCase();return list.some(item=>item.toLowerCase()===lower);
  }
  /** Profile writable files plus anything under the writable folders; profile read-only files stay read-only. */
  writable(path:string):boolean{
    if(typeof path!=='string'||this.isPrivate(resolve(this.scope.root,path)))return false;
    if(this.listed(this.scope.writablePaths,path))return true;
    return !this.listed(this.staticFiles,path)&&this.policyAllows(path,true);
  }
  private refusal(path:string,write:boolean):Error{
    const p=this.scope.filePolicy;
    const where=p?`${write?'writable':'readable'} folders ${JSON.stringify(write?p.writableRoots:p.readableRoots)} with extensions ${p.allowedExtensions.join(' ')}`:
      `profile files ${JSON.stringify(write?this.scope.writablePaths:this.staticFiles)}`;
    return Error(`${write?'not-writable':'not-readable'}: ${JSON.stringify(path)} is outside the ${where}`);
  }
  private bytesAt(path:string,root=this.scope.root,max=MAX_WRITE_BYTES):Buffer|null{
    try{return readArtifactFile(root,path,max);}
    catch(e){
      if(e instanceof Error&&e.message==='artifact-too-large')throw Error('workspace-file-too-large: '+path);
      // A missing parent folder means the file does not exist yet.
      if(e instanceof Error&&'code' in e&&e.code==='ENOENT')return null;
      throw e;
    }
  }
  private textAt(path:string):string|null{
    const bytes=this.bytesAt(path,this.scope.root,MAX_TEXT_BYTES);if(bytes===null)return null;
    const content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    if(content.includes('\0'))throw Error('workspace-file-not-text: '+path);
    return bytes.toString('utf8');
  }
  private hashAt(path:string):string|null{const bytes=this.bytesAt(path);return bytes===null?null:artifactBytesHash(bytes);}
  private readKey(path:string){return 'workspace-read:'+this.binding.workId+':'+pathKey(path);}
  private remember(path:string,hash:string|null){this.journal.put(this.readKey(path),{hash});}

  /** Bounded discovery of readable files, optionally under one folder. */
  private discover(dir?:string):{paths:string[];truncated:boolean}{
    this.authority.assertCurrent(this.binding);
    if(dir!==undefined&&(typeof dir!=='string'||dir.startsWith('/')||dir.split('/').some(part=>!part||part==='.'||part==='..')||/[\\:\x00-\x1f]/.test(dir)))
      throw Error('invalid-folder: give a folder relative to the workspace, such as documents');
    const inside=(path:string)=>dir===undefined||this.under(path,dir);
    const found=new Set<string>(this.staticFiles.filter(path=>inside(path)&&this.readable(path)&&(()=>{try{return lstatSync(artifactPath(this.scope.root,path)).isFile();}catch{return false;}})()));
    let visited=0,truncated=false;
    const p=this.scope.filePolicy;
    if(p){
      const walk=(directory:string)=>{
        if(visited>=MAX_VISITED||found.size>=MAX_DISCOVERED){truncated=true;return;}
        if(directory!=='.'&&(directory.length>240||directory.split('/').some(part=>part.startsWith('.')||HIDDEN.test(part))||
          p.excludedPaths.some(excluded=>this.under(directory,excluded))))return;
        const target=resolve(this.scope.root,directory);
        if(this.isPrivate(target))return;
        try{if(lstatSync(target).isSymbolicLink()||realpathSync(target).toLowerCase()!==target.toLowerCase())return;}catch{return;}
        const handle=opendirSync(target);
        try{for(let entry=handle.readSync();entry;entry=handle.readSync()){
          if(++visited>MAX_VISITED||found.size>=MAX_DISCOVERED){truncated=true;return;}
          const path=directory==='.'?entry.name:directory+'/'+entry.name;
          if(entry.name.startsWith('.')||entry.isSymbolicLink()||HIDDEN.test(entry.name)||p.excludedPaths.some(excluded=>this.under(path,excluded)))continue;
          if(entry.isDirectory()){if(dir===undefined||this.under(path,dir)||this.under(dir,path))walk(path);}
          else if(entry.isFile()&&inside(path)&&this.policyAllows(path))found.add(path);
        }}finally{handle.closeSync();}
      };
      artifactPath(this.scope.root,'workspace-probe.txt');
      for(const root of p.readableRoots){if(truncated)break;if(root!=='.')artifactPath(this.scope.root,root+'/workspace-probe.txt');walk(root);}
    }
    return {paths:[...found].sort(),truncated};
  }

  readFiles(paths:string[],startLine=1,maxLines=200){
    this.authority.assertCurrent(this.binding);
    if(!Array.isArray(paths)||!paths.length||paths.length>8)throw Error('invalid-read: give 1 to 8 paths');
    if(!Number.isInteger(startLine)||startLine<1||!Number.isInteger(maxLines)||maxLines<1||maxLines>500)throw Error('invalid-read-range');
    // A file counts as read only when the whole result is returned, so a refused read never allows a later replace.
    const seen:{path:string;hash:string|null}[]=[];
    const files=paths.map(path=>{
      try{
        if(!this.readable(path))throw this.refusal(path,false);
        const bytes=this.bytesAt(path,this.scope.root,MAX_TEXT_BYTES);
        if(bytes===null){seen.push({path,hash:null});return {path,missing:true};}
        if(new TextDecoder('utf-8',{fatal:true}).decode(bytes).includes('\0'))throw Error('workspace-file-not-text: '+path);
        const content=bytes.toString('utf8');
        seen.push({path,hash:artifactBytesHash(bytes)});
        const lines=content.split('\n');
        if(startLine>lines.length)return {path,totalLines:lines.length,text:'',note:'startLine is past the end of the file'};
        let text=lines.slice(startLine-1,startLine-1+maxLines).join('\n'),shown=Math.min(maxLines,lines.length-startLine+1);
        while(Buffer.byteLength(text)>32768&&shown>1){shown=Math.max(1,Math.floor(shown/2));text=lines.slice(startLine-1,startLine-1+shown).join('\n');}
        // One line can be longer than a page: cut it to a prefix of at most 32768 bytes, never inside a character.
        let lineTruncated=false;
        if(shown===1&&Buffer.byteLength(text)>32768){
          const raw=Buffer.from(text,'utf8');let cut=32768;
          while(cut>0&&((raw[cut]??0)&0xC0)===0x80)cut--;
          text=raw.subarray(0,cut).toString('utf8');lineTruncated=true;
        }
        const next=startLine+shown<=lines.length?startLine+shown:null;
        return {path,totalLines:lines.length,...(startLine>1||next?{startLine,endLine:startLine+shown-1}:{}),text,...(lineTruncated?{lineTruncated:true}:{}),...(next?{nextStartLine:next}:{})};
      }catch(error){return {path,error:error instanceof Error?error.message:String(error)};}
    });
    if(Buffer.byteLength(JSON.stringify(files))>65536)throw Error('read-too-large: read fewer files at once, or pass maxLines');
    for(const item of seen)this.remember(item.path,item.hash);
    return {files};
  }
  listFiles(dir?:string,offset=0){
    if(!Number.isSafeInteger(offset)||offset<0)throw Error('invalid-offset');
    const {paths,truncated}=this.discover(dir),page=paths.slice(offset,offset+200);
    return {files:page.map(path=>({path,...(this.writable(path)?{writable:true}:{})})),
      ...(offset+200<paths.length?{nextOffset:offset+200}:{}),...(truncated?{truncated:true,note:'Too many files; give dir to narrow the list.'}:{})};
  }
  searchFiles(query:string,dir?:string){
    if(typeof query!=='string'||!query.length||query.length>256||/[\r\n\0]/.test(query))throw Error('invalid-search: give one line of text to find');
    const {paths,truncated}=this.discover(dir),needle=query.toLowerCase(),matches:{path:string;line:number;text:string}[]=[];
    let total=0,bytes=0;
    for(const path of paths){
      let content:string|null;
      try{const raw=this.bytesAt(path,this.scope.root,MAX_TEXT_BYTES);if(raw===null)continue;bytes+=raw.length;if(bytes>MAX_COPY_BYTES)break;
        content=new TextDecoder('utf-8',{fatal:true}).decode(raw);}catch{continue;}
      content.split('\n').forEach((line,index)=>{
        if(!line.toLowerCase().includes(needle))return;
        total++;if(matches.length<50)matches.push({path,line:index+1,text:line.length>300?line.slice(0,300)+'...':line});
      });
    }
    return {matches,totalMatches:total,...(total>matches.length?{note:'Only the first 50 matches are shown; search a narrower dir or more specific text.'}:{}),
      ...(truncated||bytes>MAX_COPY_BYTES?{truncated:true}:{})};
  }

  /** Readable source text for an agent, a reviewer, an advisor or a knowledge source (same rule as read_files). */
  workerSource(path:string):{path:string;hash:string;content:string}{
    this.authority.assertCurrent(this.binding);
    if(!this.readable(path))throw this.refusal(path,false);
    const content=this.textAt(path);
    if(content===null)throw Error(`worker-source-missing: ${JSON.stringify(path)} does not exist. files lists existing input files; describe a new output path in the task instead.`);
    return {path,hash:artifactBytesHash(Buffer.from(content,'utf8')),content};
  }
  knowledgeSourceAllowed(path:string):boolean{this.authority.assertCurrent(this.binding);return this.readable(path);}
  knowledgeSource(path:string):{bytes:Buffer;hash:string}{
    const source=this.workerSource(path);const bytes=Buffer.from(source.content,'utf8');return {bytes,hash:source.hash};
  }
  /** Hashes of every readable file (bounded); a host-only fingerprint of the workspace, never shown to the model. */
  currentSourceHashes():Readonly<Record<string,string|null>>{
    const {paths}=this.discover(),out:Record<string,string|null>=Object.create(null);let total=0;
    for(const path of paths){const bytes=this.bytesAt(path);total+=bytes?.length??0;if(total>MAX_COPY_BYTES)break;out[path]=bytes===null?null:artifactBytesHash(bytes);}
    return Object.freeze(out);
  }

  /** Build the result of edits from the current text of each file. */
  planEdits(edits:{path:string;find:string;replace:string}[]):PlannedFile[]{
    if(!Array.isArray(edits)||!edits.length||edits.length>128)throw Error('invalid-edits');
    const byPath=new Map<string,Replacement[]>();
    for(const edit of edits){if(!edit||typeof edit.path!=='string')throw Error('invalid-edit');
      byPath.set(edit.path,[...(byPath.get(edit.path)??[]),{find:edit.find,replace:edit.replace}]);}
    return [...byPath].map(([path,replacements])=>{
      if(!this.writable(path))throw this.refusal(path,true);
      const original=this.textAt(path);
      if(original===null)throw Error(`edit-file-missing: ${JSON.stringify(path)} does not exist; create it with write_files`);
      return {path,bytes:Buffer.from(applyReplacements(original,replacements,path),'utf8')};
    });
  }

  /** The one write pipeline: (a) writable path, (b) unchanged since Main read it (or since the agent's base),
   * (c) checks on a temporary copy, (d) review, (e) backup of replaced files and the write. */
  async write(planned:PlannedFile[],base:WriteBase,o:{drafter:string;note?:string;sources?:string[];signal?:AbortSignal;reportChecks?:boolean}){
    this.authority.assertCurrent(this.binding);
    if(!Array.isArray(planned)||!planned.length||planned.length>64)throw Error('invalid-write: give 1 to 64 files');
    if(new Set(planned.map(f=>pathKey(f.path))).size!==planned.length)throw Error('invalid-write: a path appears twice');
    let total=0;
    for(const f of planned){
      if(!this.writable(f.path))throw this.refusal(f.path,true);
      if(!Buffer.isBuffer(f.bytes))throw Error('invalid-write');
      if(!f.binary){
        if(f.bytes.length>MAX_TEXT_BYTES)throw Error('workspace-file-too-large: '+f.path);
        const text=new TextDecoder('utf-8',{fatal:true}).decode(f.bytes);if(text.includes('\0'))throw Error('workspace-file-not-text: '+f.path);
      }
      total+=f.bytes.length;if(total>MAX_WRITE_BYTES)throw Error('write-too-large: write fewer or smaller files at once');
    }
    // (b) The owner may be editing the same files: refuse what changed since it was last seen.
    const items=planned.map(f=>{
      const current=this.bytesAt(f.path),currentHash=current===null?null:artifactBytesHash(current);
      // Nobody can read an image back to check it first, so an image only creates a new file.
      if(f.binary&&currentHash!==null)throw Error(`file-exists: ${f.path} already exists; write the image to a new path`);
      if(base==='read'){
        const seen=this.journal.get<{hash:string|null}>(this.readKey(f.path));
        if(currentHash!==null&&!seen)throw Error(`not-read: ${f.path} exists and has not been read in this conversation; read it before replacing it`);
        if(seen&&seen.hash!==currentHash)throw Error(`changed-on-disk: ${f.path} changed since you last read it; read it again`);
      }else if(currentHash!==(base[f.path]??null))
        throw Error((base[f.path]??null)===null
          ?`file-exists: ${f.path} exists in the workspace but the agent was not given it; give it in files and run the agent again`
          :`changed-on-disk: ${f.path} changed in the workspace after the agent started from it; nothing was written`);
      return {...f,current,currentHash,afterHash:artifactBytesHash(f.bytes)};
    });
    const changes=items.filter(i=>i.currentHash!==i.afterHash),unchanged=items.filter(i=>i.currentHash===i.afterHash).map(i=>i.path);
    if(!changes.length)return {written:[],unchanged};
    const notWritten=changes.map(c=>c.path);
    // (c) Checks on a temporary copy of the workspace with the new content.
    const checks=await this.runChecks(changes,o.signal);
    if('failure' in checks){
      this.consecutiveFailures++;
      const escalate=this.consecutiveFailures>=2?{escalationRecommended:true,consecutiveFailures:this.consecutiveFailures,
        escalationHint:`工作區寫入檢查已連續失敗 ${this.consecutiveFailures} 次；建議立即改派雲端代理（Codex / Gemini / Claude）或開啟跨廠討論，不要原地重複硬試。`}:{};
      return {written:[],notWritten,check:checks.failure,...escalate};
    }
    // (d) Review of exactly this result.
    let review:Record<string,unknown>|undefined;
    if(this.review){
      const reviewChanges:ReviewChange[]=changes.map(c=>{
        if(c.binary)return {path:c.path,beforeHash:c.currentHash,afterHash:c.afterHash,omitted:'binary'};
        const before=c.current===null?null:c.current.toString('utf8'),after=c.bytes.toString('utf8');
        if(Buffer.byteLength(after)+(c.current?.length??0)>96*1024)return {path:c.path,beforeHash:c.currentHash,afterHash:c.afterHash,after,omitted:'before-too-large'};
        return {path:c.path,beforeHash:c.currentHash,afterHash:c.afterHash,before,after};
      });
      const outcome=await this.review({changes:reviewChanges,checks:o.reportChecks?checks.passed:this.scope.checks.map(p=>p.id),
        ...(o.note!==undefined?{note:o.note}:{}),...(o.sources?.length?{sources:o.sources}:{}),drafter:o.drafter,currentHash:path=>this.hashAt(path),signal:o.signal});
      if(!outcome.ok){
        this.consecutiveFailures++;
        const escalate=this.consecutiveFailures>=2?{escalationRecommended:true,consecutiveFailures:this.consecutiveFailures,
          escalationHint:`跨廠審查已連續退回 ${this.consecutiveFailures} 次；建議改派更強的雲端代理或開啟多模型討論釐清硬傷。`}:{};
        return {written:[],notWritten,review:outcome.review,...escalate};
      }
      review=outcome.review;
    }
    // (e) Write, under the authority's writer fence, after comparing each file again (a review can take minutes).
    const at=Date.now(),stamp=new Date(at).toISOString().replace(/[:.]/g,'-')+'-'+(++this.seq),written:WriteRecord['files']=[];
    let failure:unknown;
    this.authority.withWriteFence(this.binding,()=>{
      for(const c of changes)if(this.hashAt(c.path)!==c.currentHash)
        throw Error(`changed-on-disk: ${c.path} changed while the checks or review ran; nothing was written`);
      o.signal?.throwIfAborted?.();
      for(const c of changes){
        try{
          let backup:string|null=null;
          if(c.current!==null){
            // Never lose the owner's file: the replaced content stays recoverable outside the workspace.
            backup=this.writeVerifiedBackup(stamp,c.path,c.current);
          }else ensureParentDirectories(this.scope.root,c.path);
          writeArtifactFile(this.scope.root,c.path,c.bytes,c.currentHash);
          written.push({path:c.path,sha256:c.afterHash,byteLength:c.bytes.length,created:c.current===null,backup,
            ...(backup&&c.current!==null?{backupSha256:c.currentHash,backupByteLength:c.current.length}:{}),...(c.binary?{binary:true as const}:{})});
        }catch(error){failure=error;break;}
      }
    });
    if(written.length){
      this.consecutiveFailures=0;
      this.journal.put('workspace-write:'+this.binding.workId+':'+stamp,{binding:{...this.binding},at,drafter:o.drafter,...(this.turn?{requestId:this.turn}:{}),files:written,review:review??null} satisfies WriteRecord);
      for(const file of written)this.remember(file.path,file.sha256);
    }
    if(failure)throw Error(`write-failed: ${written.length?'wrote '+written.map(f=>f.path).join(', ')+', then ':''}${failure instanceof Error?failure.message:String(failure)}`);
    return {written:written.map(f=>f.path),...(o.reportChecks?{checksPassed:checks.passed}:{}),...(unchanged.length?{unchanged}:{}),
      ...(written.some(f=>f.backup)?{previousVersionsKept:true}:{}),...(review?{review}:{})};
  }

  /** Copy the readable workspace into a temporary folder with the new content, then run every configured check.
   * Returns the completed check IDs or the first failure. The model's code runs as the host user here:
   * trusted-local execution, not an OS sandbox. */
  async checkCurrent(signal?:AbortSignal){
    this.authority.assertCurrent(this.binding);
    if(!this.scope.checks.length)throw Error('no-workspace-checks');
    return this.runChecks([],signal);
  }
  private async runChecks(changes:{path:string;bytes:Buffer}[],signal?:AbortSignal){
    const {paths,truncated}=this.discover();
    if(truncated)throw Error('workspace-too-large-to-check: too many files under the readable folders');
    const copy=new Map([...paths,...this.scope.checks.flatMap(p=>p.sourceFiles??[]),...changes.map(c=>c.path)].map(path=>[pathKey(path),path]));
    mkdirSync(this.checksDirectory,{recursive:true});
    const scratch=mkdtempSync(join(this.checksDirectory,'check-'));
    let keep=false;
    try{
      let bytes=0;
      for(const [key,path] of copy){
        const change=changes.find(c=>pathKey(c.path)===key),content=change?change.bytes:this.bytesAt(path);
        if(content===null)continue;
        bytes+=content.length;if(bytes>MAX_COPY_BYTES)throw Error('workspace-too-large-to-check');
        mkdirSync(dirname(join(scratch,path)),{recursive:true});writeFileSync(join(scratch,path),content,{flag:'wx'});
      }
      const scope=digest(this.scope.root);
      const profiles=[...this.scope.checks,...matchingWriteHooks(this.scope.writeHooks??[],changes.map(c=>c.path))];
      for(const profile of profiles){
        signal?.throwIfAborted();
        const profileHash=digest(profile);
        const history=[...this.journal.entries<{profileId:string;profileHash:string;result?:CheckResult}>('checks:').filter(r=>r.result?.deadlineScope===scope),
          ...this.journal.entries<{profileId:string;profileHash:string;result:CheckResult}>('check-run:'+scope+':')];
        const deadlineMs=adaptiveCheckDeadline(history,profile,profileHash);
        let result:CheckResult;
        try{result=await this.execute({...profile,timeoutMs:deadlineMs},scratch,signal);}
        catch{result={state:'unconfirmed',reason:'runner-error',exitCode:null,stdout:'',stderr:'',wallMs:0};}
        if(result.state==='passed'&&result.exitCode!==0)result={...result,state:'failed',reason:'invalid-exit-status'};
        this.journal.put('check-run:'+scope+':'+Date.now()+'-'+(++this.seq),{profileId:profile.id,profileHash,
          result:{state:result.state,reason:result.reason,exitCode:result.exitCode,wallMs:result.wallMs,deadlineMs,deadlineScope:scope,stdout:'',stderr:''}});
        if(result.state!=='passed'){
          // A check that may still be running keeps its folder; it is never cleaned up underneath it.
          if(result.state==='unconfirmed')keep=true;
          return {failure:{id:profile.id,description:profile.description,
            result:result.reason==='timeout'?'timed-out':result.state==='unconfirmed'?'did-not-finish':'failed',
            exitCode:result.exitCode,output:clip([result.stdout,result.stderr].filter(Boolean).join('\n'))}};
        }
      }
      return {passed:profiles.map(profile=>profile.id)};
    }finally{if(!keep)try{rmSync(scratch,{recursive:true,force:true,maxRetries:3,retryDelay:100});}catch{/* a leftover check folder is harmless */}}
  }

  /** Files Mira wrote in this work, newest version per path, for the owner's download list. Old applied publications
   * (written before 2026-11-30) are listed read-only from their stored rows. Current bytes are checked on download.
   * valid(revision): whether what that revision was based on still stands (a withdrawn input source hides what was
   * written from it); a hidden newest version never falls back to an older one of the same path. */
  outputFiles(oldPublications:OldPublication[]=[],valid:(revision:number)=>boolean=()=>true){
    this.authority.assertCurrent(this.binding);
    const seen=new Set<string>(),items:Record<string,unknown>[]=[];
    const add=(recordId:string,revision:number,path:string,sha256:string,byteLength:number,png:boolean)=>{
      const key=pathKey(path);
      if(seen.has(key)||!this.writable(path))return;seen.add(key);
      if(!valid(revision))return;
      items.push({publicationId:recordId,fileId:digest({publicationId:recordId,path}),revision,path,name:path.split('/').at(-1)!,sha256,byteLength,
        ...(png?{mimeType:'image/png' as const}:{}),validation:'on-download' as const});
    };
    const records=this.writeRecords().reverse();
    for(const {id,record} of records)for(const file of record.files)add(id,record.binding.revision,file.path,file.sha256,file.byteLength,extname(file.path).toLowerCase()==='.png');
    for(const p of [...oldPublications].reverse()){
      if(p.root!==this.scope.root||p.state!=='applied')continue;
      for(const change of p.changes){
        const sha256=change.binary?.sha256??(typeof change.content==='string'?artifactBytesHash(Buffer.from(change.content,'utf8')):null);
        if(sha256)add(p.id,p.binding.revision,change.path,sha256,change.binary?.byteLength??Buffer.byteLength(change.content??''),!!change.binary);
      }
    }
    return items;
  }
  readOutputFile(recordId:string,fileId:string,oldPublications:OldPublication[]=[],valid:(revision:number)=>boolean=()=>true){
    const item=this.outputFiles(oldPublications,valid).find(f=>f.publicationId===recordId&&f.fileId===fileId);
    if(!item)throw Error('output-file-not-readable');
    const bytes=this.bytesAt(String(item.path));
    if(bytes===null||artifactBytesHash(bytes)!==item.sha256)throw Error('output-file-changed');
    return {bytes,sha256:String(item.sha256),publicationId:recordId,fileId,revision:Number(item.revision),name:String(item.name),byteLength:bytes.length,
      ...(item.mimeType?{mimeType:'image/png' as const}:{})};
  }
  readWorkspaceImage(relPath:string):{bytes:Buffer;mimeType:string;name:string;byteLength:number}{
    this.authority.assertCurrent(this.binding);
    if(typeof relPath!=='string')throw Error('workspace-image-invalid');
    const normalized=relPath.startsWith('./')?relPath.slice(2):relPath;
    const match=/^documents\/images\/([^/\\]+)$/.exec(normalized);
    if(!match)throw Error('workspace-image-invalid');
    let filename:string,ext:string;
    try{({filename,ext}=validateImageFilename(match[1]!));}catch{throw Error('workspace-image-invalid');}
    if(this.isPrivate(resolve(this.scope.root,normalized)))throw Error('workspace-image-invalid');
    const realRoot=realpathSync(resolve(this.scope.root));
    let cur=realRoot;
    for(const seg of ['documents','images']){
      cur=join(cur,seg);
      let st;try{st=lstatSync(cur);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw Error('workspace-image-not-found');throw error;}
      if(st.isSymbolicLink()||!st.isDirectory())throw Error('workspace-image-invalid');
    }
    const target=join(cur,filename);
    let targetStat;
    try{targetStat=lstatSync(target);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw Error('workspace-image-not-found');throw error;}
    if(targetStat.isSymbolicLink()||!targetStat.isFile()||targetStat.nlink!==1)throw Error('workspace-image-invalid');
    const realTarget=realpathSync(target);
    if(!pathKey(realTarget).startsWith(pathKey(realRoot)+sep))throw Error('workspace-image-invalid');
    const maxBytes=20*1024*1024;
    const fd=openSync(realTarget,'r');
    let bytes:Buffer;
    try{
      const st=fstatSync(fd);
      if(!st.isFile()||st.nlink!==1||st.dev!==targetStat.dev||st.ino!==targetStat.ino||st.size<=0||st.size>maxBytes)
        throw Error('workspace-image-invalid');
      bytes=Buffer.alloc(st.size);
      let offset=0;
      while(offset<st.size){
        const n=readSync(fd,bytes,offset,st.size-offset,offset);
        if(n<=0)break;
        offset+=n;
      }
      bytes=bytes.subarray(0,offset);
    }finally{closeSync(fd);}
    const mimeType=imageMimeForExtension(ext);
    if(!bytes.length||!mimeType||!matchesMagicBytes(bytes,mimeType))throw Error('workspace-image-invalid');
    return {bytes,mimeType,name:filename,byteLength:bytes.length};
  }
  private verifiedBackupRoot(create:boolean):string{
    const raw=resolve(this.backupDirectory);
    if(create)mkdirSync(raw,{recursive:true});
    const st=lstatSync(raw);
    if(st.isSymbolicLink()||!st.isDirectory())throw Error('unsafe-backup-directory');
    const real=realpathSync(raw);
    const norm=(s:string)=>process.platform==='win32'?s.toLowerCase():s;
    if(norm(real)!==norm(raw))throw Error('unsafe-backup-directory');
    return real;
  }
  private writeVerifiedBackup(stamp:string,filePath:string,bytes:Buffer):string{
    const backupRoot=this.verifiedBackupRoot(true);
    const segments=[stamp,...filePath.split('/')];
    let cur=backupRoot;
    for(const seg of segments.slice(0,-1)){
      cur=join(cur,seg);
      try{
        const st=lstatSync(cur);
        if(st.isSymbolicLink()||!st.isDirectory())throw Error('unsafe-backup-directory');
      }catch(error){
        if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
        mkdirSync(cur);
      }
    }
    const target=join(cur,segments.at(-1)!);
    writeFileSync(target,bytes,{flag:'wx'});
    return target;
  }
  private readVerifiedBackup(file:WriteRecord['files'][number]):Buffer|null{
    if(!file.backup||!file.backupSha256)return null;
    try{
      const backupRoot=this.verifiedBackupRoot(false);
      const target=resolve(file.backup);
      const rel=relative(backupRoot,target);
      if(!rel||rel.startsWith('..')||isAbsolute(rel))return null;
      // Walk every intermediate segment inside backupRoot to reject parent symlinks/junctions.
      let cur=backupRoot;
      for(const seg of rel.split(/[\\/]/).filter(Boolean)){
        cur=join(cur,seg);
        if(lstatSync(cur).isSymbolicLink())return null;
      }
      const fd=openSync(cur,'r');
      let bytes:Buffer;
      try{
        const stat=fstatSync(fd);
        if(!stat.isFile()||stat.nlink!==1||stat.size>MAX_TEXT_BYTES)return null;
        const real=realpathSync(cur);
        const rootKey=(v:string)=>process.platform==='win32'?v.toLowerCase():v;
        if(!rootKey(real).startsWith(rootKey(backupRoot)+sep))return null;
        bytes=Buffer.alloc(stat.size);
        let offset=0;
        while(offset<stat.size){
          const n=readSync(fd,bytes,offset,stat.size-offset,offset);
          if(n<=0)break;
          offset+=n;
        }
        bytes=bytes.subarray(0,offset);
      }finally{closeSync(fd);}
      if(file.backupByteLength!==undefined&&bytes.length!==file.backupByteLength)return null;
      if(artifactBytesHash(bytes)!==file.backupSha256)return null;
      return bytes;
    }catch{return null;}
  }
  /** Recent text diffs with backup restore metadata for the web UI. */
  recentDiffs(limit=20,valid:(revision:number)=>boolean=()=>true){
    this.authority.assertCurrent(this.binding);
    const items:Array<{writeId:string;at:number;drafter:string;path:string;created:boolean;restorable:boolean;currentSha256:string;matchesCurrent:boolean;diff:LineDiff}>=[];
    const records=this.writeRecords().reverse();
    for(const {id,record} of records){
      if(!valid(record.binding.revision))continue;
      for(const file of record.files){
        if(items.length>=limit)break;
        if(file.binary||!this.writable(file.path))continue;
        const currentBytes=this.bytesAt(file.path);
        if(currentBytes===null||currentBytes.length>131072)continue;
        const currentSha256=artifactBytesHash(currentBytes);
        const matchesCurrent=currentSha256===file.sha256;
        let beforeText:string|null=null;
        let restorable=false;
        const verified=this.readVerifiedBackup(file);
        if(verified!==null){
          restorable=matchesCurrent;
          beforeText=verified.length<=131072?verified.toString('utf8'):null;
        }
        items.push({writeId:id,at:record.at,drafter:record.drafter,path:file.path,created:file.created,restorable,currentSha256,matchesCurrent,
          diff:matchesCurrent?buildLineDiff(file.created?null:beforeText,currentBytes.toString('utf8')):{added:0,removed:0,truncated:false,lines:[]}});
      }
      if(items.length>=limit)break;
    }
    return items;
  }
  /** Restore a replaced file from its hidden backup copy; backs up the current version first so nothing is lost. */
  restoreBackup(writeId:string,filePath:string,valid:(revision:number)=>boolean=()=>true,expectedCurrentHash?:string|null){
    this.authority.assertCurrent(this.binding);
    if(!this.writable(filePath))throw Error('workspace-path-not-writable');
    const entry=this.writeRecords().find(r=>r.id===writeId);
    if(!entry||!valid(entry.record.binding.revision))throw Error('workspace-backup-unavailable');
    const file=entry.record.files.find(f=>pathKey(f.path)===pathKey(filePath));
    if(!file?.backup)throw Error('workspace-backup-unavailable');
    const backupBytes=this.readVerifiedBackup(file);
    if(!backupBytes)throw Error('workspace-backup-unavailable');
    const current=this.bytesAt(filePath);
    const currentHash=current===null?null:artifactBytesHash(current);
    if(expectedCurrentHash!==undefined&&currentHash!==expectedCurrentHash)throw Error('workspace-file-changed-on-disk');
    const at=Date.now(),stamp=new Date(at).toISOString().replace(/[:.]/g,'-')+'-'+(++this.seq);
    let priorCopy:string|null=null;
    const afterHash=artifactBytesHash(backupBytes);
    this.authority.withWriteFence(this.binding,()=>{
      if(current!==null){
        priorCopy=this.writeVerifiedBackup(stamp,filePath,current);
      }else ensureParentDirectories(this.scope.root,filePath);
      writeArtifactFile(this.scope.root,filePath,backupBytes,currentHash);
    });
    const record:WriteRecord={binding:{...this.binding},at,drafter:'owner-restore',
      files:[{path:filePath,sha256:afterHash,byteLength:backupBytes.length,created:false,backup:priorCopy,
        ...(priorCopy&&current!==null?{backupSha256:currentHash,backupByteLength:current.length}:{})}],review:null};
    this.journal.put('workspace-write:'+this.binding.workId+':'+stamp,record);
    this.remember(filePath,afterHash);
    return {ok:true,path:filePath,sha256:afterHash,byteLength:backupBytes.length};
  }
  private writeRecords(){
    const prefix='workspace-write:'+this.binding.workId+':';
    return this.journal.entries<WriteRecord>(prefix).map(record=>({id:'artifact-'+digest({write:record.at,files:record.files}),record}));
  }
  /** Host-only progress signal: changes when Mira writes a file. */
  progressHash():string{return digest(this.writeRecords().map(r=>r.id));}

  extension(o:{reviewed:boolean}){
    const p=this.scope.filePolicy;
    const where=p?`Readable: ${p.readableRoots.join(', ')}${this.staticFiles.length?' and '+this.staticFiles.join(', '):''}; writable: ${p.writableRoots.join(', ')}; extensions ${p.allowedExtensions.join(' ')}.`
      :`Files: ${this.staticFiles.join(', ')}; writable: ${this.scope.writablePaths.join(', ')}.`;
    const reviewFields={note:Type.Optional(Type.String({maxLength:4000,description:o.reviewed?'What the change is for, for the reviewer.':'What the change is for.'})),
      sources:Type.Optional(Type.Array(Type.String({minLength:1,maxLength:400}),{maxItems:16,uniqueItems:true,
        description:'Workspace files the content is derived from (e.g. the inbox file a summary was written from)'+(o.reviewed?', so the reviewer can check it against them.':'.')}))};
    const after=(o.reviewed?' The host then runs the workspace checks on the result and another vendor\'s model reviews it; only then are the files written. ':' The host then runs the workspace checks on the result; only then are the files written. ')
      +'Returns written paths, or the check failure or the reviewer\'s comments (nothing is written then). Several files in one call are checked'+(o.reviewed?' and reviewed':'')+' once.';
    const writeOptions=(args:{note?:string;sources?:string[]},signal?:AbortSignal)=>({drafter:'main',
      ...(args.note!==undefined?{note:args.note}:{}),...(args.sources?.length?{sources:args.sources}:{}),...(signal?{signal}:{})});
    return defineExtension({name:'mira-workspace',tools:[
      defineTool({name:'read_files',description:'Read workspace files (1 to 8). '+where+' Long files come in pages: pass startLine (and maxLines) to continue.',
        replay:'safe',executionMode:'sequential',parameters:Type.Object({paths:Type.Array(Type.String({minLength:1,maxLength:240}),{minItems:1,maxItems:8}),
          startLine:Type.Optional(Type.Integer({minimum:1})),maxLines:Type.Optional(Type.Integer({minimum:1,maximum:500}))},{additionalProperties:false}),
        execute:async args=>json(this.readFiles(args.paths,args.startLine,args.maxLines))}),
      defineTool({name:'list_files',description:'List readable workspace files, optionally under one folder (dir). writable marks files you may write.',
        replay:'safe',executionMode:'sequential',parameters:Type.Object({dir:Type.Optional(Type.String({minLength:1,maxLength:240})),offset:Type.Optional(Type.Integer({minimum:0}))},{additionalProperties:false}),
        execute:async args=>json(this.listFiles(args.dir,args.offset))}),
      defineTool({name:'search_files',description:'Find text in readable workspace files (literal, ignores case), optionally under one folder (dir). Returns path, line number and line.',
        replay:'safe',executionMode:'sequential',parameters:Type.Object({query:Type.String({minLength:1,maxLength:256}),dir:Type.Optional(Type.String({minLength:1,maxLength:240}))},{additionalProperties:false}),
        execute:async args=>json(this.searchFiles(args.query,args.dir))}),
      defineTool({name:'write_files',description:'Create files or replace whole files with content. Replacing an existing file needs a read_files of it in this conversation, and the file must not have changed since.'+after,
        replay:'unsafe',executionMode:'sequential',parameters:Type.Object({files:Type.Array(Type.Object({path:Type.String({minLength:1,maxLength:240}),content:Type.String({maxLength:MAX_TEXT_BYTES})},{additionalProperties:false}),{minItems:1,maxItems:64}),
          ...reviewFields},{additionalProperties:false}),
        execute:async(args,_api,context)=>json(await this.write(args.files.map(f=>({path:f.path,bytes:Buffer.from(f.content,'utf8')})),'read',writeOptions(args,context.abortSignal)))}),
      defineTool({name:'edit_files',description:'Change parts of existing files: each edit replaces its find text, which must occur exactly once in the current file, with replace. Same rules as write_files.'+after,
        replay:'unsafe',executionMode:'sequential',parameters:Type.Object({edits:Type.Array(Type.Object({path:Type.String({minLength:1,maxLength:240}),
          find:Type.String({minLength:1,maxLength:MAX_TEXT_BYTES}),replace:Type.String({maxLength:MAX_TEXT_BYTES})},{additionalProperties:false}),{minItems:1,maxItems:128}),
          ...reviewFields},{additionalProperties:false}),
        execute:async(args,_api,context)=>json(await this.write(this.planEdits(args.edits),'read',writeOptions(args,context.abortSignal)))}),
    ]});
  }
}
