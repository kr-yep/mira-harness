import { randomUUID,createHash } from 'node:crypto';
import { dirname,join } from 'node:path';
import type { MainOutcome } from './main.ts';
import type { MainPort } from './main-port.ts';
import { ServiceInbox, conversationSearchTerms, type ServiceConversation, type InboxClaim, type ConversationProject, type InboxAttachmentSelection, type InboxRequest, type BranchActivation, type BranchInputRef } from './service-inbox.ts';
import {branchSourceBlockers,type BranchSourceSnapshot} from './branch-source.ts';
import {InputFileStore,type InputFileProvider} from '../knowledge/input-file-store.ts';
import {PastedImageStore,validateImageRefs,type PastedImageRef} from '../knowledge/pasted-images.ts';
import {liveStreamHub} from '../host/live-stream.ts';
import {maybeRunCliUpdateCheck} from '../host/cli-update-check.ts';
import {hostApprovalGate} from '../host/approval-gate.ts';
import {validateTextUploadPolicy,type DecodePolicy} from '../knowledge/input-file-format.ts';
import {validateDocumentInputPolicy,type DocumentInputPolicy} from '../documents/document-input-format.ts';
import type {RecoveryDecision} from './main-recovery.ts';
import type {ContinuationPlan} from './main-continuation.ts';
import {digest} from './main-journal.ts';
import type {ConversationNamer} from './conversation-namer.ts';

type Main=MainPort;
export type MainServiceOptions={inboxFile:string;openWork:(workId:string,input?:{inputFiles:InputFileProvider})=>Promise<Main>;maxActiveWorks?:number;
  /** Trusted private-route opt-in. The factory must install the exact provider in Main. */
  inputFiles?:{directory:string;policy:DecodePolicy;documentPolicy?:DocumentInputPolicy;documentProjects?:ConversationProject[]};
  projects?:Array<ConversationProject&{title:string}>};
/** The local model's idle release as the service sees it (src/runtime/host/model-idle.ts implements it). */
export type LocalModelGate={ready():Promise<void>;settled():void;readonly state:string};
const interrupted:MainOutcome={state:'blocked',message:'這一輪沒有做完，你的要求有存好。先看「這次做了什麼」：如果有結果還沒確認，要先確認；沒有的話，說「繼續」或換個說法就好。',evidence:[]};

/** A host service independent of any browser/terminal connection. No timer retries.
 * openWork is a trusted allowlisted resolver, never a model-provided path/config.
 * Existing Main journals remain responsible for provider admission and tool effects.
 */
export class MainService {
  readonly inbox:ServiceInbox;
  private readonly options:MainServiceOptions;
  private readonly executorId=randomUUID();
  private readonly mains=new Map<string,Promise<Main>>();
  private readonly fileStores=new Map<string,InputFileStore>();
  private readonly imageStore:PastedImageStore;
  private readonly jobs=new Map<string,{workId:string;abort:AbortController;promise:Promise<void>}>();
  private readonly transitions=new Map<string,Promise<unknown>>();
  private readonly listeners=new Set<()=>void>();
  private readonly stopIntents=new Map<string,number>();
  private stopping=false;
  private transitionCloseFailed=false;
  private recoveringFileWithdrawals=false;
  private closePromise:Promise<void>|undefined;
  private localModel:LocalModelGate|undefined;
  private readonly projectBindings:NonNullable<MainServiceOptions['projects']>;
  constructor(options:MainServiceOptions){
    if(!Number.isInteger(options.maxActiveWorks??4)||(options.maxActiveWorks??4)<1||(options.maxActiveWorks??4)>16)
      throw Error('invalid-service-concurrency');
    if(options.inputFiles){
      const {directory,policy}=options.inputFiles;
      if(typeof directory!=='string'||!directory.trim())throw Error('invalid-input-file-directory');
      validateTextUploadPolicy(policy);
      if(policy.maxBytes>4*1024*1024)throw Error('input-file-policy-exceeds-knowledge-storage');
      const {documentPolicy,documentProjects}=options.inputFiles;
      if(documentPolicy!==undefined||documentProjects!==undefined){
        if(documentPolicy===undefined||documentProjects===undefined)throw Error('document-input-scope-required');
        validateDocumentInputPolicy(documentPolicy);
        if(!Number.isSafeInteger(Math.ceil(documentPolicy.maxBytes/3)*4+8192))throw Error('invalid-document-input-policy');
        if(!Array.isArray(documentProjects)||documentProjects.length<1||documentProjects.length>64)throw Error('invalid-document-input-projects');
        const seen=new Set<string>();
        for(const project of documentProjects){
          if(!project||typeof project!=='object'||Array.isArray(project)||![Object.prototype,null].includes(Object.getPrototypeOf(project)))throw Error('invalid-document-input-projects');
          const keys=Reflect.ownKeys(project),id=Object.getOwnPropertyDescriptor(project,'id'),hash=Object.getOwnPropertyDescriptor(project,'profileHash');
          if(keys.length!==2||!keys.includes('id')||!keys.includes('profileHash')||!id||id.get||id.set||!hash||hash.get||hash.set||
            typeof id.value!=='string'||!/^[a-zA-Z0-9_-]{1,120}$/.test(id.value)||typeof hash.value!=='string'||!/^[a-f0-9]{64}$/.test(hash.value)||seen.has(id.value))throw Error('invalid-document-input-projects');
          if(!options.projects?.some(entry=>entry.id===id.value))throw Error('document-input-project-not-configured');
          seen.add(id.value);
        }
      }
    }
    this.options={...options,...(options.inputFiles?{inputFiles:structuredClone(options.inputFiles)}:{})};this.inbox=new ServiceInbox(options.inboxFile);
    this.imageStore=new PastedImageStore(join(dirname(options.inboxFile),'pasted-images'));
    this.inbox.migrateLegacyPastedImages(row=>{
      try{
        const byReq=this.imageStore.refsForRequest(row.id);
        return byReq.length?byReq:this.imageStore.refsForClient(row.conversationId,row.clientRequestId);
      }catch{return [];}
    });
    this.projectBindings=structuredClone(options.projects??[]);
  }
  projects(){return {items:this.projectBindings.map(entry=>({id:entry.id,title:entry.title,
    acceptsPdf:this.documentScope(entry)}))};}
  renameConversation(id:string,title:string,expectedTitle:string){
    const result=this.inbox.renameConversation(id,title,expectedTitle);this.changed();return result;
  }
  setConversationPinned(id:string,pinned:boolean){const result=this.inbox.setConversationPinned(id,pinned);this.changed();return result;}
  async conversationInput(conversationId:string,id:string){
    const chat=this.inbox.conversation(conversationId);let item:InboxRequest;
    try{item=this.inbox.get(id);}catch(e){if(e instanceof Error&&e.message==='unknown-inbox-request')throw Error('conversation-input-not-found');throw e;}
    if(item.conversationId!==conversationId||item.binding.workId!==chat.workId)throw Error('conversation-input-not-found');
    return this.options.inputFiles?this.inspect(chat.workId,main=>this.presented(main,item)):item;
  }
  async searchConversations(query:string,trashed=false,cursor?:string){
    const terms=conversationSearchTerms(query),fold=(value:string)=>value.replace(/[A-Z]/g,c=>c.toLowerCase());
    type Match={kind:'title'|'message'|'answer';text:string;requestId?:string;revision?:number};
    const items:Array<ServiceConversation&{match?:Match}>=[],sourceCursor=this.inbox.sourceCursor();let unavailableConversations=0;
    // At most 30 candidate works per request. Empty partial pages can still have a continuation.
    const page=this.inbox.searchConversations(query,trashed,cursor);
    for(const chat of page.items.slice(0,30)){
      cursor=page.cursorFor(chat);
      if(!terms.length){items.push(chat);continue;}
      const found=new Set<string>();let match:Match|undefined;
      const take=(candidate:Match)=>{const text=fold(candidate.text),hits=terms.filter(term=>text.includes(term));
        for(const term of hits)found.add(term);
        if(hits.length&&(!match||match.kind==='title'))match=candidate;
      };
      take({kind:'title',text:chat.title});
      if(found.size<terms.length)for(const item of this.inbox.searchInputs(chat.id,query,'message')){
        take({kind:'message',text:item.message,requestId:item.id,revision:item.binding.revision});if(found.size===terms.length)break;
      }
      if(found.size<terms.length){
        const remaining=terms.filter(term=>!found.has(term)).join(' ');
        const readAnswers=(main?:Main)=>{
          for(const item of this.inbox.searchInputs(chat.id,remaining,'answer')){
            const shown=main?this.presented(main,item):item;
            if(shown.outcome&&shown.outcome.message===item.outcome?.message)take({kind:'answer',text:shown.outcome.message,requestId:item.id,revision:item.binding.revision});
            if(found.size===terms.length)break;
          }
        };
        // Do not open a dormant Main for a user-message-only candidate.
        let hasAnswer=false;for(const _item of this.inbox.searchInputs(chat.id,remaining,'answer')){hasAnswer=true;break;}
        if(hasAnswer){
          if(this.options.inputFiles){try{
            if(this.transitions.has(chat.workId))throw Error('work-transition-in-progress');
            await this.inspect(chat.workId,readAnswers);
          }catch{unavailableConversations++;}}else readAnswers();
        }
      }
      if(found.size!==terms.length||!match)continue;
      const start=Math.max(0,Math.min(...terms.map(term=>fold(match!.text).indexOf(term)).filter(index=>index>=0))-45);
      items.push({...chat,match:{...match,text:(start?'…':'')+match.text.slice(start,start+180)+(match.text.length>start+180?'…':'')}});
    }
    if(this.inbox.sourceCursor()!==sourceCursor)throw Error('conversation-search-changed');
    return {items,nextCursor:page.items.length>30?cursor:null,sourceCursor,unavailableConversations};
  }
  setConversationTrashed(id:string,trashed:boolean){
    const chat=this.inbox.conversation(id);
    if(trashed&&(this.transitions.has(chat.workId)||[...this.jobs.values()].some(job=>job.workId===chat.workId)))throw Error('conversation-work-active');
    const result=this.inbox.setConversationTrashed(id,trashed);this.changed();return result;
  }
  routingForWork(workId:string){return this.projectBindings.length?{projects:structuredClone(this.projectBindings),canRoute:(id:string)=>{
    const input=this.inbox.get(id);return input.binding.workId===workId&&input.state==='running'&&!input.routedFrom&&!this.inbox.isPaused(workId);
  }}:undefined;}
  routes(workId:string){return this.inbox.routes(workId).map(({source,target,conversation})=>({sourceRequestId:source.id,
    conversationId:conversation.id,title:conversation.title,project:this.projectForWork(conversation.workId),state:target.state,
    paused:this.inbox.isPaused(workId)||this.inbox.isPaused(conversation.workId),...(target.outcome?{outcome:target.outcome}:{})}));}
  private routeTarget(outcome:Extract<MainOutcome,{state:'routed'}>){
    const project=this.projectBindings.find(p=>p.id===outcome.project.id);
    if(!project)throw Error('conversation-project-not-configured');return {id:project.id,profileHash:project.profileHash};
  }
  projectForWork(workId:string){const binding=this.inbox.conversationForWork(workId).project;if(!binding)return null;
    const entry=this.projectBindings.find(p=>p.id===binding.id);
    if(!entry)throw Error('conversation-project-not-configured');return {id:entry.id,title:entry.title};}
  createConversation(requestId:string,projectId?:string){
    if(this.stopping)throw Error('service-stopping');
    const entry=projectId===undefined?undefined:this.projectBindings.find(p=>p.id===projectId);
    if(projectId!==undefined&&!entry)throw Error('conversation-project-not-configured');
    const chat=this.inbox.createConversation(requestId,entry?{id:entry.id,profileHash:entry.profileHash}:undefined);this.changed();
    maybeRunCliUpdateCheck(undefined, undefined, { stateDir: join(dirname(this.options.inboxFile), 'cli-update'), skipBinaries: this.activeWorkCount > 0 });
    return chat;
  }
  createBranch(requestId:string,sourceConversationId:string,cutoffRequestId:string,carriedRequestIds:readonly string[]){
    if(this.stopping)throw Error('service-stopping');
    const source=this.inbox.conversation(sourceConversationId);this.projectForWork(source.workId);
    const branch=this.inbox.createBranch(requestId,sourceConversationId,cutoffRequestId,carriedRequestIds);
    this.changed();return {conversation:this.inbox.conversation(branch.conversationId),branch};
  }
  branchDraft(conversationId:string){this.projectForWork(this.inbox.conversation(conversationId).workId);return this.inbox.branchDraft(conversationId)??null;}
  branchSelection(conversationId:string,cutoffRequestId:string,after=0){
    this.projectForWork(this.inbox.conversation(conversationId).workId);
    return this.inbox.branchSelection(conversationId,cutoffRequestId,after);
  }
  /** One bounded operation before first send. Existing transition locks prevent
   * source work from launching while its idle native handles are being drained. */
  private async submitWithLineage(input:Parameters<ServiceInbox['submit']>[0]){
    const sourceRows=():BranchInputRef[]=>{
      const branch=this.inbox.branch(input.conversationId),rows=branch&&!branch.activatedRequestId?this.inbox.branchSources(input.conversationId):[];
      if(input.rerunOf)rows.push(this.inbox.rerunSource(input.conversationId,input.binding.workId,input.rerunOf));
      return rows;
    };
    const rows=sourceRows();
    if(!rows.length||rows.some(row=>!['answered','blocked','routed'].includes(row.state)))throw Error('branch-source-input-unfinished');
    const sourceIds=[...new Set(rows.map(row=>row.binding.workId))],locked=[...new Set([input.binding.workId,...sourceIds])];
    if(locked.some(id=>this.transitions.has(id))||[...this.jobs.values()].some(job=>locked.includes(job.workId)))throw Error('branch-source-busy');
    const stops=new Map(locked.map(id=>[id,this.stopIntents.get(id)??0]));
    let release!:()=>void;const transition=new Promise<void>(done=>{release=done;});
    locked.forEach(id=>this.transitions.set(id,transition));
    const mains=new Map<string,Main>();
    const assertState=()=>{
      if(this.stopping||locked.some(id=>(this.stopIntents.get(id)??0)!==stops.get(id)))throw Error('service-state-changed');
      for(const id of sourceIds)this.projectForWork(id);
    };
    try{
      for(const id of sourceIds){assertState();const main=await this.main(id);mains.set(id,main);
        if(typeof main.branchSnapshot!=='function'||typeof main.closeIdleForBranch!=='function')throw Error('branch-source-runtime-unqualified');
        const blockers=branchSourceBlockers(main.branchSnapshot(),true);
        if(blockers.length)throw Error('branch-source-unsettled',{cause:blockers});}
      for(const main of mains.values()){await main.closeIdleForBranch();assertState();}
      const executionGate=():BranchActivation=>{
        assertState();const current=sourceRows();
        if(digest(current.map(({id,state,binding})=>({id,state,binding})))!==digest(rows.map(({id,state,binding})=>({id,state,binding}))))throw Error('branch-source-changed');
        const snapshots:BranchSourceSnapshot[]=[...mains.values()].map(main=>main.branchSnapshot());
        for(const snapshot of snapshots){const blockers=branchSourceBlockers(snapshot);
          if(blockers.length)throw Error('branch-source-unsettled',{cause:blockers});}
        const actions:BranchActivation['actions']=current.map(row=>({workId:row.binding.workId,kind:'request',id:row.id,state:row.state,
          receiptHash:digest({id:row.id,state:row.state,binding:row.binding})}));
        for(const s of snapshots){for(const [kind,items] of [['call',s.calls],['worker',s.workers]] as const)
          for(const item of items)actions.push({workId:s.binding.workId,kind,id:item.id,state:item.state,receiptHash:digest(item)});
          for(const item of s.documents.operations)actions.push({workId:s.binding.workId,kind:'document',id:item.id,state:item.state,receiptHash:item.receiptHash});}
        return {sources:snapshots.map(s=>({workId:s.binding.workId,revision:s.binding.revision,receiptHash:digest(s)})),actions};
      };
      return this.inbox.submit({...input,executionGate});
    }finally{for(const id of locked)if(this.transitions.get(id)===transition)this.transitions.delete(id);release();this.wake();}
  }
  /** Local delivery hint after a durable change. Reconnects replay the inbox event cursor. */
  subscribe(listener:()=>void):()=>void{
    if(this.stopping)throw Error('service-stopping');
    this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};
  }
  get activeWorkCount():number{return this.jobs.size;}
  private openedMains=new Map<string,Main>();
  /** Local worker calls still running in open conversations (a turn may end while its worker keeps going). */
  get localWorkersRunning():number{let n=0;
    for(const [id,main] of this.openedMains){if(!this.mains.has(id)){this.openedMains.delete(id);continue;}n+=main.localWorkersRunning();}
    return n;}
  /** Host-owned idle release of the local model (2026-11-28). Each claimed input waits for the model before it runs;
   * the gate learns from these calls when the owner writes, and from settled() when the service goes quiet. */
  attachLocalModel(gate:LocalModelGate):()=>void{
    this.localModel=gate;return ()=>{if(this.localModel===gate)this.localModel=undefined;};
  }
  localModelChanged():void{this.changed();}
  private namer:ConversationNamer|undefined;private labeling:Promise<void>|undefined;private labelAgain=false;
  // A conversation already asked in this run (labelled, or no usable answer) is skipped until the host restarts;
  // two misses in a row end the pass.
  private readonly labelMissed=new Set<string>();
  /** Model-written conversation titles (owner 2026-12-02). Runs after a reply settles, one conversation at a time,
   * never wakes a sleeping local model, and leaves the first-sentence title when the model is unreachable. */
  attachNamer(namer:ConversationNamer):()=>void{
    this.namer=namer;this.labelConversations();return ()=>{if(this.namer===namer)this.namer=undefined;};
  }
  labelConversations():Promise<void>{
    if(!this.namer)return Promise.resolve();
    if(this.labeling){this.labelAgain=true;return this.labeling;}
    const run=async()=>{
      do{
        this.labelAgain=false;
        let misses=0;
        for(const chat of this.inbox.unlabeledConversations(20).filter(chat=>!this.labelMissed.has(chat.id))){
          const namer=this.namer;
          if(!namer||this.stopping||this.localModel&&this.localModel.state!=='running')return;
          // Unreachable: stop and try again after the next reply. A reply without a usable label: skip this one.
          let label;try{label=await namer({first:chat.first,reply:chat.reply});}catch{return;}
          if(this.stopping)return;
          if(!label){this.labelMissed.add(chat.id);if(++misses>=2)return;continue;}
          misses=0;
          // Once per conversation per run: a model title that itself reads like the first message is not asked again.
          this.labelMissed.add(chat.id);
          try{this.inbox.labelConversation(chat.id,{expectedTitle:chat.title,title:label.title,topic:label.topic,replace:chat.replaceTitle});}catch{continue;}
          this.changed();
        }
      }while(this.labelAgain);
    };
    this.labeling=run().catch(()=>{}).finally(()=>{this.labeling=undefined;});
    return this.labeling;
  }
  get localModelState():string|undefined{return this.localModel?.state;}
  private changed():void{
    // A disconnected/failing observer must not change execution or cause a resend.
    for(const listener of this.listeners)try{listener();}catch{}
  }
  private main(workId:string):Promise<Main>{
    if(this.stopping)throw Error('service-stopping');
    let pending=this.mains.get(workId);
    if(!pending){
      const provider=this.options.inputFiles?this.fileStore(workId).forMain():undefined;
      pending=(provider?this.options.openWork(workId,{inputFiles:provider}):this.options.openWork(workId)).then(async main=>{
        if(main.binding.workId!==workId){await main.close();throw Error('service-work-binding-mismatch');}
        if(main.inputFilesIdentity!==provider?.identity){await main.close();throw Error('input-file-main-provider-mismatch');}
        if(main.documentInputIdentity!==provider?.documentIdentity){await main.close();throw Error('document-input-main-provider-mismatch');}
        this.openedMains.set(workId,main);return main;
      });
      this.mains.set(workId,pending);
      void pending.catch(()=>{if(this.mains.get(workId)===pending)this.mains.delete(workId);});
    }
    return pending;
  }
  private async closeTransitionMain(main:Main){
    try{await main.close();}
    catch(error){this.transitionCloseFailed=true;throw error;}
    finally{this.mains.delete(main.binding.workId);}
  }
  private fileStore(workId:string){
    if(!this.options.inputFiles)throw Error('input-files-not-enabled');
    const conversation=this.inbox.conversationForWork(workId);
    let store=this.fileStores.get(workId);
    if(!store){const {directory,policy,documentPolicy}=this.options.inputFiles;
      store=new InputFileStore({directory,policy,workId,inbox:this.inbox,...(this.documentScope(conversation.project)?{documentPolicy}:{})});
      this.fileStores.set(workId,store);}return store;
  }
  /** Host API only: drafts never enter the model; bytes remain in private Knowledge storage. */
  async uploadFile(conversationId:string,clientUploadId:string,value:unknown){
    if(this.stopping)throw Error('service-stopping');
    const {workId}=this.inbox.conversation(conversationId),store=this.fileStore(workId);
    if(this.transitions.has(workId))throw Error('work-transition-in-progress');
    await this.main(workId);
    if(this.stopping||this.transitions.has(workId))throw Error('service-state-changed');
    const draft=store.upload(conversationId,clientUploadId,value);this.changed();return draft;
  }
  private documentScope(project:ConversationProject|undefined){return !!project&&!!this.options.inputFiles?.documentProjects?.some(entry=>entry.id===project.id);}
  inputFilePolicy(conversationId?:string){
    if(!this.options.inputFiles)return {enabled:false as const};
    const project=conversationId===undefined?undefined:this.inbox.conversation(conversationId).project;
    const {policy,documentPolicy,documentProjects}=this.options.inputFiles,maxBodyBytes=Math.ceil(policy.maxBytes/3)*4+8192;
    const documents=documentPolicy&&(conversationId===undefined||this.documentScope(project))?{format:'pdf' as const,maxBytes:documentPolicy.maxBytes,
      allowedExtensions:['.pdf'],maxBodyBytes:Math.ceil(documentPolicy.maxBytes/3)*4+8192,
      ...(conversationId===undefined?{projects:structuredClone(documentProjects!)}:{})}:undefined;
    return {enabled:true as const,format:'utf8-text',...structuredClone(policy),maxBodyBytes:documents&&conversationId!==undefined?Math.max(maxBodyBytes,documents.maxBodyBytes):maxBodyBytes,
      ...(documents?{documents}:{})};
  }
  files(conversationId:string){
    if(!this.options.inputFiles)return {policy:this.inputFilePolicy(),items:[]};
    this.inbox.conversation(conversationId);
    return {policy:this.inputFilePolicy(conversationId),items:this.options.inputFiles?this.inbox.listFileDrafts(conversationId).map(file=>({
      ...file,withdrawalPending:(()=>{const intent=this.inbox.fileWithdrawalForUpload(conversationId,file.uploadId);
        return intent?.state==='pending'?{operationId:intent.operationId,expectedFileRevision:intent.expectedFileRevision}:false;})()})):[]};
  }
  async previewFile(conversationId:string,uploadId:string,sha256:string,revision:number,offset=0){
    const {workId}=this.inbox.conversation(conversationId);
    return this.inspect(workId,()=>this.fileStore(workId).preview(conversationId,uploadId,sha256,revision,offset));
  }
  assertFilePreviewCurrent(conversationId:string,preview:Parameters<InputFileStore['assertPreviewCurrent']>[1]){
    const {workId}=this.inbox.conversation(conversationId);this.fileStore(workId).assertPreviewCurrent(conversationId,preview);
  }
  discardFile(conversationId:string,uploadId:string,revision:number){
    if(this.stopping)throw Error('service-stopping');const {workId}=this.inbox.conversation(conversationId);
    this.fileStore(workId);if(this.transitions.has(workId))throw Error('work-transition-in-progress');
    const file=this.inbox.discardFileDraft(conversationId,uploadId,revision);this.changed();return file;
  }
  /** Host-only source withdrawal. Intent commits before any wait/stop, and remains gated on failure. */
  async withdrawFile(conversationId:string,uploadId:string,expectedFileRevision:number,operationId:string){
    if(this.stopping)throw Error('service-stopping');
    const {workId}=this.inbox.conversation(conversationId),store=this.fileStore(workId);
    if(this.transitions.has(workId))throw Error('work-transition-in-progress');
    const intent=this.inbox.beginFileWithdrawal(conversationId,uploadId,expectedFileRevision,operationId);this.changed();
    if(intent.state==='completed'){
      // Replays verify the original authority receipt; they never rotate again or resend.
      const main=await this.main(workId),proof=main.readInputWithdrawal(operationId);
      const rotation=proof?main.readContextTransition(proof.transitionId):undefined;
      if(!proof||proof.workId!==workId||proof.uploadId!==uploadId||proof.sha256!==intent.sha256||
        !rotation||rotation.workId!==workId||rotation.fromRevision!==proof.fromRevision||rotation.toRevision!==proof.toRevision||
        digest({transitionId:proof.transitionId,fromRevision:proof.fromRevision,toRevision:proof.toRevision})!==digest(intent.proof))
        throw Error('input-file-withdrawal-fence-unverified');
      return intent;
    }
    const transition=(async()=>{
      const main=await this.main(workId);
      let proof:Awaited<ReturnType<Main['withdrawInputSource']>>;
      let resolutions;
      try{
        const fence=main.withdrawInputSource({operationId,uploadId,sha256:intent.sha256});
        const active=[...this.jobs.entries()].filter(([,job])=>job.workId===workId);for(const [,job] of active)job.abort.abort();
        const [fenced,...joined]=await Promise.allSettled([fence,...active.map(([,job])=>job.promise)] as const);
        if(fenced.status==='rejected')throw fenced.reason;
        const failure=joined.find(job=>job.status==='rejected');
        if(failure)throw failure.reason;
        proof=fenced.value;
        const saved=main.readInputWithdrawal(operationId),rotation=main.readContextTransition(proof.transitionId);
        if(digest(saved)!==digest(proof)||proof.workId!==workId||proof.uploadId!==uploadId||proof.sha256!==intent.sha256||
          !rotation||rotation.workId!==workId||rotation.fromRevision!==proof.fromRevision||rotation.toRevision!==proof.toRevision)
          throw Error('input-file-withdrawal-fence-unverified');
        const file=this.inbox.fileDraft(conversationId,uploadId),{status:_,revision:__,...metadata}=file;
        store.withdraw(metadata,operationId);
        resolutions=intent.affectedRoots?.map(root=>{
          const item=this.inbox.get(root.requestId);
          if(digest(item.binding)!==digest(root.binding)||createHash('sha256').update(item.message).digest('hex')!==root.messageHash)
            throw Error('withdrawal-root-identity-conflict');
          let stopKind:'service-job-joined'|'inbox-executor-stopped'|undefined;
          if(active.some(([id])=>id===item.id))stopKind='service-job-joined';
          else try{this.inbox.assertWithdrawalExecutorStopped(item.id);stopKind='inbox-executor-stopped';}catch{/* Main may have a settled stop receipt; otherwise no restart. */}
          const resolution=main.planInputWithdrawal(item.id,item.binding.revision,item.message,proof,stopKind);
          return {requestId:item.id,disposition:resolution.disposition,evidenceHash:digest(resolution)};
        });
      }finally{await this.closeTransitionMain(main);}
      const completed=this.inbox.completeFileWithdrawal(operationId,{transitionId:proof.transitionId,fromRevision:proof.fromRevision,toRevision:proof.toRevision},resolutions);
      this.changed();return completed;
    })();
    this.transitions.set(workId,transition);
    try{return await transition;}finally{if(this.transitions.get(workId)===transition)this.transitions.delete(workId);this.wake();}
  }
  async recoverFileWithdrawals(){
    if(this.recoveringFileWithdrawals)throw Error('file-withdrawal-recovery-in-progress');
    this.recoveringFileWithdrawals=true;
    const completed:string[]=[],needsInspection:string[]=[];
    try{for(const intent of this.inbox.pendingFileWithdrawals()){
        if(this.transitions.has(intent.workId)){needsInspection.push(intent.operationId);continue;}
        try{await this.withdrawFile(intent.conversationId,intent.uploadId,intent.expectedFileRevision,intent.operationId);completed.push(intent.operationId);}
        catch{needsInspection.push(intent.operationId);}
      }}finally{this.recoveringFileWithdrawals=false;}
    return {completed,needsInspection};
  }
  saveImage(conversationId:string,dataBase64:string,name:string){
    if(this.stopping)throw Error('service-stopping');
    if(typeof conversationId!=='string'||!/^[\w-]{1,120}$/.test(conversationId))throw Error('invalid-inbox-id');
    // Multi-conversation hosts register every chat; single-conversation mode uses a fixed id without a table row.
    try{
      this.inbox.conversation(conversationId);
      if(this.inbox.conversationTrashed(conversationId))throw Error('conversation-trashed');
    }catch(error){
      if(error instanceof Error&&error.message==='conversation-trashed')throw error;
      if(this.inbox.conversations().items.length>0)throw error;
    }
    return this.imageStore.save(dataBase64,name,conversationId);
  }
  async submit(conversationId:string,clientRequestId:string,workId:string,message:string,expectedRevision?:number,attachments?:readonly InboxAttachmentSelection[],rerunOf?:string,images?:readonly PastedImageRef[]){
    if(this.stopping)throw Error('service-stopping');
    if(attachments?.length&&!this.options.inputFiles)throw Error('input-files-not-enabled');
    const validImages=validateImageRefs(images);
    if(validImages.some(ref=>!this.imageStore.hasForConversation(conversationId,ref)))throw Error('pasted-image-not-found');
    const old=this.inbox.find(conversationId,clientRequestId);
    if(old){
      if(old.attachmentManifest&&!this.options.inputFiles)throw Error('input-files-not-enabled');
      if(old.binding.workId!==workId||old.message!==message||(expectedRevision!==undefined&&old.binding.revision!==expectedRevision))throw Error('inbox-request-conflict');
      // The Inbox owns canonical selection & image validation, order, and exact retry identity atomically.
      this.inbox.submit({conversationId,clientRequestId,binding:old.binding,message,attachments,rerunOf,...(validImages.length?{images:validImages}:{})});
      this.wake();
      if(!old.outcome)return old;
      const outcome=await this.inspect(workId,main=>{
        try{
          // The inbox keeps the submitted revision. A committed refresh/continuation
          // may have delivered its answer in a later phase; validate that exact phase.
          if(typeof main.continuationPhase!=='function'||typeof main.receipt!=='function')return interrupted;
          const phase=main.continuationPhase(old.id,old.binding.revision,old.message);
          const receipt=main.receipt(phase.requestId,phase.revision);
          if(receipt.input&&receipt.input.message!==phase.message)return interrupted;
          if(!receipt.outcome){
            // Operational failures can have an inbox receipt without formal delivery.
            // They must never let an earlier answered view certify an unfinished phase.
            return old.outcome?.state==='blocked'?main.filterKnowledgeOutcome(old.outcome,phase.revision)??interrupted:interrupted;
          }
          if(!receipt.input)return interrupted;
          if(receipt.outcome.state==='blocked')return receipt.outcome;
          return digest(receipt.outcome)===digest(old.outcome)?old.outcome:interrupted;
        }catch{return interrupted;}
      });
      return outcome===old.outcome?old:{...old,state:'blocked' as const,outcome};
    }
    if(this.inbox.conversationTrashed(conversationId))throw Error('conversation-trashed');
    if(this.transitions.has(workId))throw Error('work-transition-in-progress');
    const main=await this.main(workId);
    if(this.stopping||this.transitions.has(workId))throw Error('service-state-changed');
    if(expectedRevision!==undefined&&main.binding.revision!==expectedRevision)throw Error('stale-service-revision');
    if(validImages.length&&main.supportsImages===false)throw Error('model-images-unsupported');
    const input={conversationId,clientRequestId,binding:main.binding,message,attachments,rerunOf,...(validImages.length?{images:validImages}:{})};
    const branch=this.inbox.branch(conversationId);
    const item=rerunOf||branch&&!branch.activatedRequestId?await this.submitWithLineage(input):this.inbox.submit(input);
    this.changed();this.wake();return item;
  }
  /** Start only unsent queued input. Previously claimed input requires recovery inspection. */
  wake():void{
    if(this.stopping||this.recoveringFileWithdrawals)return;
    while(this.jobs.size<(this.options.maxActiveWorks??4)){
      const claim=this.inbox.claimNext(this.executorId,[...this.transitions.keys()]);
      if(!claim)return;
      const abort=new AbortController();
      const promise=this.execute(claim,abort.signal).finally(()=>{this.jobs.delete(claim.request.id);liveStreamHub.clearSteps(claim.request.binding.workId);hostApprovalGate.cancelWork(claim.request.binding.workId);this.wake();
        if(!this.jobs.size)this.localModel?.settled();this.changed();});
      this.jobs.set(claim.request.id,{workId:claim.request.binding.workId,abort,promise});
      this.changed();
      // Retain running on storage/settlement failure; wait/close observes the rejection.
      void promise.catch(()=>{});
    }
  }
  private async execute(claim:InboxClaim,signal:AbortSignal):Promise<void>{
    const item=claim.request;let outcome:MainOutcome,target:ConversationProject|undefined;
    try{
      if(item.attachmentManifest&&!this.options.inputFiles)throw Error('input-files-not-enabled');
      if(this.localModel){try{await this.localModel.ready();}catch{throw Error('local-model-unavailable');}signal.throwIfAborted();}
      let main=await this.main(item.binding.workId),requestId=item.id;
      for(;;){
        signal.throwIfAborted();if(this.inbox.isPaused(item.binding.workId))throw Error('work-paused');
        const phase=main.prepareInput(item.id,item.binding.revision,item.message);
        requestId=phase.requestId;
        if(phase.refresh&&phase.revision===phase.refresh.fromRevision){
          if(main.receipt(phase.requestId,phase.revision).input)throw Error('input-refresh-already-begun');
          main=await this.advance(main,phase.refresh,signal);continue;
        }
        if(phase.plan)main=await this.advance(main,phase.plan,signal);
        if(main.binding.revision!==phase.revision){
          outcome={state:'blocked',message:'目標已經改過了，所以這則舊的要求沒有執行（原文還在）。',evidence:[]};break;
        }
        const receipt=main.receipt(phase.requestId,phase.revision);
        if(receipt.input&&receipt.input.message!==phase.message)throw Error('service-main-input-conflict');
        if(receipt.outcome){outcome=receipt.outcome;break;}
        if(!receipt.input){const refresh=main.planInputRefresh(phase);if(refresh){main=await this.advance(main,refresh,signal);continue;}}
        const saved=main.planContinuation(phase);
        if(saved){main=await this.advance(main,saved,signal);continue;}
        {
          const status=main.status();
          main.assertContinuationSafe();
          if(status.active&&!status.active.finished)throw Error('main-needs-reconciliation-or-amendment');
          const images=item.images?.length?this.imageStore.load(item.images):[];
          outcome=await main.run(phase.requestId,phase.message,signal,images.length?images:undefined);
        }
        signal.throwIfAborted();
        const next=main.planContinuation(phase);
        if(!next)break;
        main=await this.advance(main,next,signal);
      }
      if(outcome.state==='routed'){
        signal.throwIfAborted();main.assertProjectRouteSafe(requestId);
        target=this.routeTarget(outcome);
      }
    }catch(error){outcome=error instanceof Error&&error.message==='local-model-unavailable'
      ?{state:'blocked',message:'沒能叫醒本機的 Mira 模型，這則訊息還沒送出。請稍後再傳一次；如果一直這樣，請在你的電腦上打開 Mira 控制台查看模型狀態。',evidence:[]}
      :error instanceof Error&&error.message==='input-files-not-enabled'
      ?{state:'blocked',message:'檔案收到了，但你的電腦上的 Mira 還沒開啟讀檔功能，所以這則先沒有送出。',evidence:[]}
      :error instanceof Error&&error.message==='skill-source-changed-reload-host'
      ?{state:'blocked',message:'Mira 用的技能檔案剛被改過，要在你的電腦上重新啟動 Mira 才能接著做。你的要求有存好。',evidence:[]}
      :error instanceof Error&&error.message==='work-history-exceeds-context-budget'
      ?{state:'blocked',message:'這段對話累積的要求太多，我一次接不下了，這次沒有送出（之前的內容都還在）。開一個新對話，把現在要做的事說一次就好。',evidence:[]}
      :error instanceof Error&&error.message==='memory-continuation-limit'
        ?{state:'blocked',message:'這件事我重來了三次還是沒做完，先停下來免得一直空轉（之前的內容都還在）。可以換個說法再交代一次。',evidence:[]}:interrupted;}
    // Operational blocked outcomes retain the Main's unknown receipts; they do not release provider budget.
    if(outcome.state==='routed')this.inbox.settleProjectRoute(claim,target!,outcome.contextId);
    else this.inbox.settle(claim,outcome);
    this.changed();
    if(outcome.state==='answered')void this.labelConversations();
  }
  private async advance(main:Main,plan:Pick<ContinuationPlan,'revision'|'fromRevision'|'transitionId'>,signal:AbortSignal):Promise<Main>{
    const workId=main.binding.workId;
    if(this.stopping||this.transitions.has(workId))throw Error('work-transition-in-progress');
    const transition=(async()=>{
      signal.throwIfAborted();if(this.inbox.isPaused(workId))throw Error('work-paused');
      if(main.binding.revision===plan.revision){
        const prior=main.readContextTransition(plan.transitionId);
        if(!prior||prior.workId!==workId||prior.fromRevision!==plan.fromRevision||prior.toRevision!==plan.revision)throw Error('context-transition-unverified');
        return main;
      }
      if(main.binding.revision!==plan.fromRevision)throw Error('stale-continuation-phase');
      await main.amend(plan.transitionId);await main.close();this.mains.delete(workId);
      signal.throwIfAborted();const next=await this.main(workId);this.changed();return next;
    })();
    this.transitions.set(workId,transition);
    try{return await transition;}finally{this.transitions.delete(workId);}
  }
  private async inspect<T>(workId:string,read:(main:Main)=>T):Promise<T>{
    for(;;){
      const transition=this.transitions.get(workId);if(transition){await transition;continue;}
      const main=await this.main(workId);if(this.transitions.has(workId))continue;
      return read(main);
    }
  }
  private presented(main:Main,item:InboxRequest):InboxRequest{
    if(!item.outcome)return item;
    let outcome:MainOutcome|undefined;
    try{const phase=main.continuationPhase(item.id,item.binding.revision,item.message);
      outcome=main.filterKnowledgeOutcome(item.outcome,phase.revision);
    }catch{outcome=interrupted;}
    return outcome?{...item,state:outcome.state,outcome}:{...item,state:'blocked',outcome:interrupted};
  }
  /** Current source-valid views only. Original Inbox rows/events are never rewritten. */
  async inputs(workId:string,limit=100){
    if(!this.options.inputFiles)return this.inbox.list(workId,limit);
    return this.inspect(workId,main=>this.inbox.list(workId,limit).map(item=>this.presented(main,item)));
  }
  async events(conversationId:string,after=0,limit=100){
    if(!this.options.inputFiles)return this.inbox.events(conversationId,after,limit);
    const {workId}=this.inbox.conversation(conversationId);
    return this.inspect(workId,main=>this.inbox.events(conversationId,after,limit).map(event=>({...event,data:this.presented(main,event.data)})));
  }
  async routesView(workId:string){
    if(!this.options.inputFiles)return this.routes(workId);
    return Promise.all(this.inbox.routes(workId).map(async({source,target,conversation})=>{
      let shown:InboxRequest;try{shown=await this.inspect(target.binding.workId,main=>this.presented(main,target));}
      catch{shown={...target,state:'blocked',outcome:interrupted};}
      return {sourceRequestId:source.id,conversationId:conversation.id,title:conversation.title,project:this.projectForWork(conversation.workId),state:shown.state,
        paused:this.inbox.isPaused(workId)||this.inbox.isPaused(conversation.workId),...(shown.outcome?{outcome:shown.outcome}:{})};
    }));
  }
  status(workId:string){return this.inspect(workId,main=>({main:main.status(),paused:this.inbox.isPaused(workId),
    running:this.inbox.running().filter(r=>r.binding.workId===workId),
    locallyExecuting:[...this.jobs.entries()].filter(([,job])=>job.workId===workId).map(([id])=>id)}));}
  usage(workId:string){return this.inspect(workId,main=>({usage:main.usage()}));}
  outputFiles(workId:string){return this.inspect(workId,main=>main.outputFiles());}
  workspaceDiffs(workId:string){return this.inspect(workId,main=>main.workspaceDiffs());}
  restoreWorkspaceFile(workId:string,writeId:string,filePath:string,expectedCurrentHash?:string|null){
    if(this.inbox.running().length)throw Error('workspace-restore-while-running');
    return this.inspect(workId,main=>{if(this.inbox.running().length)throw Error('workspace-restore-while-running');return main.restoreWorkspaceFile(writeId,filePath,expectedCurrentHash);});
  }
  refreshProviderUsage(workId:string){return this.inspect(workId,main=>main.refreshProviderUsage());}
  outputRead(workId:string,publicationId:string,fileId:string){return this.inspect(workId,main=>main.outputRead(publicationId,fileId));}
  workspaceImage(workId:string,relPath:string){return this.inspect(workId,main=>main.workspaceImage(relPath));}
  memoryReminders(workId:string){return this.inspect(workId,main=>main.memoryReminders());}
  miraSelf(workId:string){return this.inspect(workId,main=>main.miraSelf());}
  latestDiary(workId:string){return this.inspect(workId,main=>main.latestDiary());}
  // A conversation in progress keeps the style it started with, so an undo needs no wait for running work.
  styleRevert(workId:string,changeId:number){return this.inspect(workId,main=>main.styleRevert(changeId));}
  memoryBrowse(workId:string,query='',offset=0,retracted=false,view?:string){return this.inspect(workId,main=>main.memoryBrowse(query,offset,retracted,view));}
  memoryInspect(workId:string,id:string,offset=0){return this.inspect(workId,main=>{
    const packet=main.memoryInspect(id,offset);
    // Link an entry back to the conversation it came from, when its source is a turn of a known conversation.
    let sourceConversation:{id:string;title:string}|undefined;
    // A page edit records the owner as source; the conversation link comes from the entry's first version.
    let ref=String(packet.current?.source?.ref??'');
    if(ref==='owner-memory-page')try{ref=String(main.memoryVersion(id,1)?.source?.ref??'');}catch{ref='';}
    const work=/:input:conversation:(.+):\d+:[^:]+$/.exec(ref)?.[1];
    if(work)try{const c=this.inbox.conversationForWork(work);sourceConversation={id:c.id,title:c.title};}catch{/* not a conversation here */}
    return {...packet,...(sourceConversation?{sourceConversation}:{})};
  });}
  /** Memory is shared by every conversation, so a page edit waits until no turn is running anywhere. */
  memoryOwnerEdit(workId:string,id:string,seenVersion:number,change:{title?:string;statement?:string;remove?:boolean}){
    if(this.inbox.running().length)throw Error('memory-edit-while-running');
    // Checked again next to the write: opening the conversation awaits, and a turn may start meanwhile (review 2026-11-29).
    return this.inspect(workId,main=>{if(this.inbox.running().length)throw Error('memory-edit-while-running');
      return main.memoryOwnerEdit(id,seenVersion,change);});
  }
  topicBrowse(workId:string,query='',offset=0,view?:string){return this.inspect(workId,main=>{
    const page=main.topicBrowse(query,offset,view);
    return {...page,items:page.items.map(item=>({...item,conversationId:this.inbox.conversationForWork(item.workId).id}))};
  });}
  topicInspect(workId:string,id:string){return this.inspect(workId,main=>main.topicInspect(id));}
  memoryVersion(workId:string,id:string,version:number){return this.inspect(workId,main=>main.memoryVersion(id,version));}
  memoryExport(workId:string){return this.inspect(workId,main=>main.memoryExport());}
  /** Pinned host control only; not a model tool or browser-supplied recovery decision. */
  async reconcile(workId:string,target:'main'|'worker'|'input',id:string,decision:RecoveryDecision|{executionStopped:true;evidence:string}){
    if(this.stopping||this.transitions.has(workId)||[...this.jobs.values()].some(job=>job.workId===workId))throw Error('service-work-busy');
    if(target==='input'){
      const item=this.inbox.get(id);if(item.binding.workId!==workId)throw Error('recovery-outside-work');
      const result=this.inbox.reconcileInterrupted(id,decision);this.changed();return result;
    }
    if(target!=='main'&&target!=='worker')throw Error('invalid-recovery-target');
    if(!decision||!('outcome' in decision))throw Error('provider-recovery-decision-required');
    const main=await this.main(workId);main.reconcile(target,decision,id);
  }
  /** No inference: restore formal outcomes or queue only a proved new continuation phase after its old owner stopped. */
  async recover(){
    if(this.stopping)throw Error('service-stopping');
    const fileWithdrawals=this.inbox.pendingFileWithdrawals().length?await this.recoverFileWithdrawals():undefined;
    const recovered:string[]=[],requeued:string[]=[],needsInspection:string[]=[];
    for(const item of this.inbox.running()){
      if(this.jobs.has(item.id))continue;
      try{
        this.inbox.assertRecoverable(item.id);
        if(item.attachmentManifest&&!this.options.inputFiles)throw Error('input-files-not-enabled');
        const main=await this.main(item.binding.workId),phase=main.continuationPhase(item.id,item.binding.revision,item.message);
        if(phase.refresh&&!main.receipt(phase.requestId,phase.revision).input){
          const plan=phase.refresh,current=main.binding.revision;
          if(main.receipt(item.id,plan.revision).input)throw Error('input-refresh-already-begun');
          if(current!==plan.fromRevision&&current!==plan.revision)throw Error('stale-input-refresh');
          if(current===plan.revision){
            const transition=main.readContextTransition(plan.transitionId);
            if(!transition||transition.workId!==item.binding.workId||transition.fromRevision!==plan.fromRevision||transition.toRevision!==plan.revision)
              throw Error('input-refresh-transition-unverified');
          }
          this.inbox.requeueContinuation(item.id);requeued.push(item.id);this.changed();continue;
        }
        if(main.originalInput(item.id,item.binding.revision)?.message!==item.message)throw Error('continuation-input-conflict');
        const receipt=main.receipt(phase.requestId,phase.revision);
        if(receipt.input&&receipt.input.message!==phase.message)throw Error('service-main-input-conflict');
        if(receipt.input&&receipt.outcome){
          if(receipt.outcome.state==='routed'){
            if(main.binding.revision!==phase.revision)throw Error('stale-project-route');
            main.assertProjectRouteSafe(phase.requestId);
            this.inbox.recoverProjectRoute(item.id,item.message,this.routeTarget(receipt.outcome),receipt.outcome.contextId);
          }else this.inbox.recoverCompleted(item.id,item.message,receipt.outcome);
          recovered.push(item.id);
        }
        else if(phase.plan&&!receipt.input){
          const revision=main.binding.revision;
          if(revision!==phase.plan.fromRevision&&revision!==phase.revision)throw Error('stale-continuation-phase');
          this.inbox.requeueContinuation(item.id);requeued.push(item.id);
        }else if(main.planContinuation(phase)){this.inbox.requeueContinuation(item.id);requeued.push(item.id);}
        else if(receipt.input&&receipt.stopped?.recovery.safeToContinue){
          // Restore the stopped-attempt status only, never replay input or release unknown effects.
          this.inbox.recoverCompleted(item.id,item.message,receipt.stopped);recovered.push(item.id);
        }
        else{needsInspection.push(item.id);continue;}
        this.changed();
      }catch{needsInspection.push(item.id);}
    }
    return {recovered,requeued,needsInspection,...(fileWithdrawals?{fileWithdrawals}:{})};
  }
  async waitForIdle():Promise<void>{
    // No polling; newly eligible queued inputs are started by each job's completion.
    while(this.jobs.size)await Promise.all([...this.jobs.values()].map(job=>job.promise));
  }
  /** Stops locally executing work, without treating remote cancellation as a non-send receipt. */
  async stopWork(workId:string):Promise<void>{
    this.stopIntents.set(workId,(this.stopIntents.get(workId)??0)+1);
    this.inbox.pauseWork(workId);
    const workIds=new Set([workId,...this.inbox.activeRouteWorks(workId)]);
    for(const id of workIds)if(id!==workId){
      this.stopIntents.set(id,(this.stopIntents.get(id)??0)+1);
      this.inbox.pauseWork(id);
    }
    this.changed();
    const active=[...this.jobs.values()].filter(job=>workIds.has(job.workId));
    for(const job of active)job.abort.abort();
    // A formally waiting-user turn may have no inbox job while its children still run.
    // Stop existing Main instances only; never open/resume a paused work just to stop it.
    const mains=await Promise.all([...workIds].flatMap(id=>this.mains.has(id)?[this.mains.get(id)!]:[]));
    await Promise.all([...active.map(job=>job.promise),...mains.map(main=>main.stop())]);
  }
  resumeWork(workId:string):void{
    if(this.stopping||this.transitions.has(workId))throw Error('service-state-changed');
    for(const id of this.inbox.activeRouteWorks(workId)){
      if(this.transitions.has(id))throw Error('work-transition-in-progress');
    }
    // Destination pauses are independent. Resume them explicitly in their own chat;
    // resuming a source must not override a user's separate destination stop.
    this.inbox.pauseWork(workId,false);this.changed();this.wake();
  }
  /** Explicit revision correction. Main carries accepted history when its memory view remains valid. */
  async amend(workId:string,expectedRevision:number){
    if(this.stopping)throw Error('service-stopping');
    if(this.transitions.has(workId))throw Error('work-transition-in-progress');
    const linked:string[]=[],stopIntent=this.stopIntents.get(workId)??0;
    const transition=(async()=>{
      const main=await this.main(workId);
      if(main.binding.revision!==expectedRevision)throw Error('stale-service-revision');
      const destinations=this.inbox.activeRouteWorks(workId);
      for(const id of destinations)if(this.transitions.has(id))throw Error('work-transition-in-progress');
      for(const id of destinations){this.transitions.set(id,this.transitions.get(workId)!);linked.push(id);}
      const stops=new Map([[workId,stopIntent],...destinations.map(id=>[id,this.stopIntents.get(id)??0] as const)]);
      const pauses=new Set<string>(),attempted=new Map<string,Main>();
      let amended=false;
      try{
        // Persist every stop before asynchronous authority changes. A crash leaves the
        // destination stopped, and its old queued revision cannot execute after amendment.
        for(const id of stops.keys()){
          const paused=this.inbox.isPaused(id);this.inbox.pauseWork(id);
          if(!paused)pauses.add(id);
        }
        for(const id of destinations){
          const destination=await this.main(id);attempted.set(id,destination);await destination.amend();
        }
        attempted.set(workId,main);
        const binding=await main.amend();
        amended=true;
        return binding;
      }finally{
        const rotated=new Map([...attempted].filter(([,handle])=>handle.readWorkRevision()!==handle.binding.revision));
        const active=[...this.jobs.values()].filter(job=>rotated.has(job.workId));
        for(const job of active)job.abort.abort();
        const joined=await Promise.allSettled(active.map(job=>job.promise));
        const closed=await Promise.allSettled([...rotated.values()].map(handle=>this.closeTransitionMain(handle)));
        const failure=[...joined,...closed].find(result=>result.status==='rejected');
        const resume=amended&&!failure?[workId]:[...pauses].filter(id=>!rotated.has(id));
        for(const id of resume)if((this.stopIntents.get(id)??0)===stops.get(id))this.inbox.pauseWork(id,false);
        if(amended&&failure)throw failure.reason;
      }
    })();
    this.transitions.set(workId,transition);
    try{return await transition;}finally{for(const id of [workId,...linked])if(this.transitions.get(id)===transition)this.transitions.delete(id);this.wake();}
  }
  close():Promise<void>{
    this.stopping=true;
    this.listeners.clear();
    return this.closePromise??=(async()=>{
      for(const job of this.jobs.values())job.abort.abort();
      await Promise.allSettled([...this.transitions.values()]);
      const jobs=await Promise.allSettled([...this.jobs.values()].map(job=>job.promise));
      const mains=await Promise.allSettled([...this.mains.values()]);
      const closed=await Promise.allSettled(mains.flatMap(item=>item.status==='fulfilled'?[item.value.close()]:[]));
      const stores=await Promise.allSettled([...this.fileStores.values()].map(store=>Promise.resolve().then(()=>store.close())));
      if(!this.transitionCloseFailed&&closed.every(item=>item.status==='fulfilled'))this.inbox.executorStopped(this.executorId);
      this.inbox.close();
      const failure=[...jobs,...closed,...stores].find(item=>item.status==='rejected');
      if(failure?.status==='rejected')throw failure.reason;
    })();
  }
}
