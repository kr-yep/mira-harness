import {KnowledgeTools} from './knowledge-tools.ts';
import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {digest,type MainJournal} from '../main/main-journal.ts';
import type {Binding,InputWithdrawalProof} from '../main/work-authority.ts';
import {isDocumentBlob,type InboxFileMetadata} from '../main/service-inbox.ts';
import type {ConversationProject} from '../main/service-inbox.ts';
import type {InputFileProvider} from './input-file-store.ts';
import {AcceptedInputResolver,type AcceptedInputOwner} from '../main/accepted-input-resolver.ts';
import type {DocumentOwner,DocumentSourceSpec} from '../documents/document-source.ts';
export type AcceptedDocumentSource={owner:Extract<DocumentOwner,{kind:'accepted'}>;sha256:string;byteLength:number};
type Owner=AcceptedInputOwner;
type DocumentContextOwner={inputIdentity:string;documentIdentity:string;requestId:string;conversation:string;binding:Binding;messageHash:string;project?:ConversationProject;manifestHash?:string};
type DocumentContextPhase={ownerId:string;ownerHash:string;requestId:string;revision:number;messageHash:string};
type DocumentSelection={requestId:string;revision:number;contextOwnerHash:string;contextPhaseHash:string;uploadId:string};
type Phase={ownerId:string;manifestHash:string;messageHash:string;unavailable?:Array<{uploadId:string;proofHash:string}>;selection?:DocumentSelection};
type StatusDependency={ownerId:string;uploadId:string;hash:string};
/** One scoped read engine over the SAME immutable store used by host intake. */
export class InputFileTools{
 readonly knowledge:KnowledgeTools;
 private readonly resolver:AcceptedInputResolver;
 private readonly options:{provider:InputFileProvider;directory:string;binding:Binding;project?:ConversationProject;journal:MainJournal;guard:()=>void;bindingGuard:()=>void;currentRequest:()=>string|undefined;
  withdrawalValid?:(file:InboxFileMetadata,proof:InputWithdrawalProof,revision:number)=>boolean};
 constructor(options:InputFileTools['options']){
  if(!options.provider||!/^([a-f0-9]{64})$/.test(options.provider.identity)||typeof options.provider.storeDirectory!=='string'||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(options.provider.projectId)||
    !['request','available','read'].every(key=>typeof options.provider[key as 'request'|'available'|'read']==='function'))throw Error('invalid-input-file-provider');
  this.options=options;
  this.resolver=new AcceptedInputResolver({provider:options.provider,workId:options.binding.workId,project:options.project});
  this.knowledge=new KnowledgeTools({directory:options.directory,projectId:options.provider.projectId,storeDirectory:options.provider.storeDirectory,
   binding:options.binding,journal:options.journal,shared:true,dependencyNamespace:'input-files',readOnlyToolPrefix:'input',
   workspace:{knowledgeSourceAllowed:path=>!!this.file(path),knowledgeSource:path=>{
    const file=this.file(path);if(!file)throw Error('input-file-unavailable');const bytes=this.bytes(file);return {bytes,hash:file.sha256};}},
   guard:options.guard,bindingGuard:options.bindingGuard,currentRequest:options.currentRequest});
 }
 private ownerKey(id:string){return 'file-input-owner:'+this.options.binding.workId+':'+id;}
 private prefix(revision=this.options.binding.revision){return 'file-input-phase:conversation:'+this.options.binding.workId+':'+revision+':';}
 private owners(){return this.options.journal.entries<Owner>('file-input-owner:'+this.options.binding.workId+':');}
 private statusPrefix(revision=this.options.binding.revision){return 'file-input-status:conversation:'+this.options.binding.workId+':'+revision+':';}
 private proof(file:InboxFileMetadata,revision=this.options.binding.revision){
  const proof=this.options.provider.withdrawal?.(file);
  return proof&&this.options.withdrawalValid?.(file,proof,revision)?proof:undefined;
 }
 private status(owner:Owner,file:InboxFileMetadata){
  this.verified(owner);const proof=this.proof(file);
  let available=false;if(!proof&&this.options.provider.available(file)){try{this.bytes(file,owner);available=true;}catch{}}
  return {requestId:owner.requestId,submittedRevision:owner.binding.revision,manifestHash:owner.manifest.hash,uploadId:file.uploadId,name:file.name,
   sha256:file.sha256,byteLength:file.byteLength,...file.blob,status:proof?'withdrawn':available?'available':'unavailable',...(proof?{withdrawal:proof}:{})};
 }
 private statusValid(revision:number){
  for(const item of this.options.journal.entries<StatusDependency>(this.statusPrefix(revision))){
   const owner=this.options.journal.get<Owner>(this.ownerKey(item.ownerId)),file=owner?.manifest.items.find(f=>f.uploadId===item.uploadId);
   if(!owner||!file||digest(this.status(owner,file))!==item.hash)return false;
  }return true;
 }
 private bytes(file:InboxFileMetadata,owner?:Owner){
  const selected=owner??this.owners().find(owner=>owner.manifest.items.some(item=>item.uploadId===file.uploadId&&JSON.stringify(item)===JSON.stringify(file)));
  if(!selected)throw Error('input-file-outside-manifest');
  return this.resolver.read(selected,file.uploadId,item=>!!this.proof(item));
 }
 private verified(owner:Owner){
  return this.resolver.verify(owner);
 }
 private contextOwnerKey(root:string){return 'file-input-context-owner:'+this.options.binding.workId+':'+root;}
 private contextPrefix(revision=this.options.binding.revision){return 'file-input-context-phase:'+this.options.binding.workId+':'+revision+':';}
 private contextOwner(root:string):DocumentContextOwner{
  const provider=this.options.provider,current=provider.requestContext?.(root);
  if(!provider.documentIdentity||!current||current.requestId!==root||current.binding.workId!==this.options.binding.workId||
   !current.conversation||current.project?.id!==this.options.project?.id||current.project?.profileHash!==this.options.project?.profileHash)
   throw Error('document-request-context-unavailable');
  if(!['running','answered','waiting_user','blocked'].includes(current.state))throw Error('document-request-context-not-started');
  const files=provider.request(root);
  if(files&&(files.requestId!==root||digest(files.binding)!==digest(current.binding)||files.message!==current.message||
   files.manifest.items.some(file=>file.conversationId!==current.conversation)))throw Error('document-request-context-changed');
  if(files)this.resolver.owner(files);
  return {inputIdentity:provider.identity,documentIdentity:provider.documentIdentity,requestId:root,conversation:current.conversation,
   binding:current.binding,messageHash:digest(current.message),...(current.project?{project:current.project}:{}),...(files?{manifestHash:files.manifest.hash}:{})};
 }
 private verifyContextPhase(phase:DocumentContextPhase):DocumentContextOwner{
  const saved=this.options.journal.get<DocumentContextOwner>(this.contextOwnerKey(phase.ownerId));
  if(!saved||digest(saved)!==phase.ownerHash||digest(this.contextOwner(phase.ownerId))!==phase.ownerHash)throw Error('document-request-context-changed');
  const input=this.options.journal.get<{message:string}>('input:conversation:'+this.options.binding.workId+':'+phase.revision+':'+phase.requestId);
  if(!phase.requestId||!Number.isSafeInteger(phase.revision)||phase.revision<saved.binding.revision||
   (phase.requestId===saved.requestId&&phase.messageHash!==saved.messageHash)||(input&&digest(input.message)!==phase.messageHash))
   throw Error('document-request-context-phase-changed');
  return saved;
 }
 private verifyContextSources(context:DocumentContextOwner,phase?:DocumentContextPhase):void{
  const current=this.options.provider.request(context.requestId);
  if(!current){if(context.manifestHash)throw Error('document-request-context-changed');return;} // Real empty-file root; no synthetic manifest.
  if(current.manifest.hash!==context.manifestHash)throw Error('document-request-context-changed');
  const saved=this.options.journal.get<Owner>(this.ownerKey(context.requestId));
  if(!saved)throw Error('document-current-context-not-admitted');
  const phases=phase?this.options.journal.entries<Phase>(this.prefix(phase.revision)).filter(item=>item.ownerId===context.requestId):[];
  if(phase&&!phases.length)throw Error('document-current-context-not-admitted');
  this.resolver.resolve(saved,'text',file=>{
   if(!phase)return false;const proof=this.proof(file,phase.revision);
   return !!proof&&phases.every(item=>item.unavailable?.some(omitted=>omitted.uploadId===file.uploadId&&omitted.proofHash===digest(proof)));
  });
  if(saved.manifest.items.some(file=>file.conversationId!==context.conversation))throw Error('document-source-context-mismatch');
 }
 private activeContext(){
  this.options.bindingGuard();const requestId=this.options.currentRequest();
  if(!requestId)throw Error('document-current-request-required');
  const phase=this.options.journal.get<DocumentContextPhase>(this.contextPrefix()+requestId);
  if(!phase||phase.requestId!==requestId||phase.revision!==this.options.binding.revision)throw Error('document-current-context-not-admitted');
  const owner=this.verifyContextPhase(phase);this.verifyContextSources(owner,phase);return {requestId,phase,owner};
 }
 private verifySelection(phase:Phase):void{
  const selection=phase.selection;if(!selection)return;
  const current=this.options.journal.get<DocumentContextPhase>(this.contextPrefix(selection.revision)+selection.requestId);
  if(!current||current.requestId!==selection.requestId||current.revision!==selection.revision||digest(current)!==selection.contextPhaseHash||
   current.ownerHash!==selection.contextOwnerHash||phase.messageHash!==current.messageHash)
   throw Error('document-source-selection-changed');
  const context=this.verifyContextPhase(current);this.verifyContextSources(context);
  const owner=this.options.journal.get<Owner>(this.ownerKey(phase.ownerId));
  if(!owner||owner.manifest.hash!==phase.manifestHash)throw Error('document-source-selection-changed');
  if(!['running','answered','waiting_user','blocked'].includes(this.verified(owner).state))throw Error('document-source-root-not-started');
  const files=this.resolver.resolve(owner,'document'),file=files.find(file=>file.uploadId===selection.uploadId);
  if(!file||file.conversationId!==context.conversation||file.project?.id!==context.project?.id||file.project?.profileHash!==context.project?.profileHash)
   throw Error('document-source-selection-changed');
 }
 /** Explicit host admission of one historical PDF to an actual current request.
  * It preserves original source ownership and never repeats the old request. */
 selectDocumentSource(rootRequestId:string,uploadId:string):AcceptedDocumentSource{
  const context=this.activeContext(),owner=this.options.journal.get<Owner>(this.ownerKey(rootRequestId));
  if(!owner)throw Error('document-source-not-admitted');
  const files=this.resolver.resolve(owner,'document'),current=this.verified(owner),file=files.find(file=>file.uploadId===uploadId);
  if(!['running','answered','waiting_user','blocked'].includes(current.state))throw Error('document-source-root-not-started');
  if(!file||owner.manifest.items.some(item=>item.conversationId!==context.owner.conversation)||
   file.project?.id!==context.owner.project?.id||file.project?.profileHash!==context.owner.project?.profileHash)throw Error('document-source-context-mismatch');
  const selection:DocumentSelection={requestId:context.requestId,revision:this.options.binding.revision,contextOwnerHash:context.phase.ownerHash,
   contextPhaseHash:digest(context.phase),uploadId};
  const phase:Phase={ownerId:rootRequestId,manifestHash:owner.manifest.hash,messageHash:context.phase.messageHash,selection};
  this.verifySelection(phase);this.options.bindingGuard();
  this.options.journal.fixed(this.prefix()+'selected-'+digest({requestId:context.requestId,rootRequestId,uploadId}),phase);
  return this.documentSource(rootRequestId,uploadId);
 }
 /** Host-only document authority. Never call the aggregate guard here: document
  * ledger validation itself calls this guard. Original Inbox binding is verified
  * by the resolver; the operation binding is the CURRENT Main revision. */
 private documentOwners(){
  this.options.bindingGuard();
  if(!this.options.currentRequest())throw Error('document-current-request-required');
  if(this.options.provider.requestContext)this.activeContext();
  const result:Owner[]=[];
  for(const phase of this.options.journal.entries<Phase>(this.prefix())){
   this.verifySelection(phase);
   const owner=this.options.journal.get<Owner>(this.ownerKey(phase.ownerId));
   if(!owner||owner.requestId!==phase.ownerId||phase.manifestHash!==owner.manifest.hash)throw Error('document-source-not-admitted');
   if(!result.some(item=>item.requestId===owner.requestId))result.push(owner);
  }
  return result;
 }
 private documentFiles(owner:Owner){
  const phases=this.options.journal.entries<Phase>(this.prefix()).filter(phase=>phase.ownerId===owner.requestId);
  for(const phase of phases){
   this.verifySelection(phase);
   const unavailable=phase.unavailable??[];
   if(new Set(unavailable.map(item=>item.uploadId)).size!==unavailable.length)throw Error('document-source-admission-changed');
   for(const item of unavailable){
    const file=owner.manifest.items.find(file=>file.uploadId===item.uploadId),proof=file&&this.proof(file);
    if(!proof||digest(proof)!==item.proofHash)throw Error('document-source-admission-changed');
   }
  }
  const omitted=(file:InboxFileMetadata)=>!!this.proof(file)&&phases.every(phase=>phase.unavailable?.some(item=>item.uploadId===file.uploadId));
  // resolve validates the ORIGINAL root binding/message, ordered mixed manifest,
  // project/profile, provider identities and ALL remaining bytes before narrowing.
  const files=this.resolver.resolve(owner,'document',omitted);
  const current=this.verified(owner);
  if(!['running','answered','waiting_user','blocked'].includes(current.state))throw Error('document-source-root-not-started');
  if(owner.manifest.items.some(file=>file.conversationId!==owner.manifest.items[0]!.conversationId))throw Error('document-source-conversation-mismatch');
  return phases.some(phase=>!phase.selection)?files:files.filter(file=>phases.some(phase=>phase.selection?.uploadId===file.uploadId));
 }
 private documentMetadata(owner:Owner,file:InboxFileMetadata):AcceptedDocumentSource{
  if(!file.project||!owner.documentIdentity)throw Error('document-source-project-required');
  return {owner:{kind:'accepted',conversation:file.conversationId,projectId:file.project.id,projectProfileHash:file.project.profileHash,
   uploadId:file.uploadId,rootRequestId:owner.requestId,manifestHash:owner.manifest.hash,inputIdentity:owner.identity,documentIdentity:owner.documentIdentity},
   sha256:file.sha256,byteLength:file.byteLength};
 }
 /** Bounded metadata only; no raw filename, paths, blob descriptors or bytes. */
 documentSources(offset=0,limit=20):AcceptedDocumentSource[]{
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>20)throw Error('invalid-document-source-query');
  const sources=this.documentOwners().flatMap(owner=>this.documentFiles(owner).map(file=>this.documentMetadata(owner,file)));
  this.options.bindingGuard();return sources.slice(offset,offset+limit);
 }
 /** Whether an uploaded PDF is still available to this work; a withdrawn upload is not, so its conversions are unreadable. */
 documentUploadCurrent(rootRequestId:string,uploadId:string):boolean{
  try{
   const file=this.options.provider.request(rootRequestId)?.manifest.items.find(item=>item.uploadId===uploadId);
   return !!file&&this.options.provider.available(file);
  }catch{return false;}
 }
 /** Exact explicit selection prevents guessing between accepted source roots. */
 documentSource(rootRequestId:string,uploadId:string):AcceptedDocumentSource{
  const owner=this.documentOwners().find(owner=>owner.requestId===rootRequestId);
  if(!owner)throw Error('document-source-not-admitted');
  const file=this.documentFiles(owner).find(file=>file.uploadId===uploadId);
  if(!file)throw Error('document-source-unavailable');
  const source=this.documentMetadata(owner,file);this.options.bindingGuard();return source;
 }
 documentSourceGuard(spec:Readonly<DocumentSourceSpec>):void{
  this.options.bindingGuard();
  if(digest(spec.binding)!==digest(this.options.binding))throw Error('document-operation-binding-mismatch');
  if(spec.owner.kind!=='accepted')throw Error('document-source-not-accepted');
  const source=this.documentSource(spec.owner.rootRequestId,spec.owner.uploadId);
  if(digest(spec.owner)!==digest(source.owner)||spec.rawSha256!==source.sha256)throw Error('document-source-identity-mismatch');
  this.options.bindingGuard();
 }
 /** Raw original bytes and filename remain exclusively in the host API. */
 readDocumentSource(spec:Readonly<DocumentSourceSpec>):{name:string;sha256:string;bytes:Buffer}{
  this.documentSourceGuard(spec);
  if(spec.owner.kind!=='accepted')throw Error('document-source-not-accepted');
  const rootRequestId=spec.owner.rootRequestId;
  const owner=this.documentOwners().find(owner=>owner.requestId===rootRequestId)!;
  const file=owner.manifest.items.find(file=>file.uploadId===spec.owner.uploadId)!;
  const bytes=this.resolver.read(owner,file.uploadId,item=>!!this.proof(item));
  this.documentSourceGuard(spec);return {name:file.name,sha256:file.sha256,bytes};
 }
 private assertProject(file:InboxFileMetadata){
  if(file.project?.id!==this.options.project?.id||file.project?.profileHash!==this.options.project?.profileHash)throw Error('input-file-project-mismatch');
 }
 private file(path:string):InboxFileMetadata|undefined{
  for(const owner of this.owners()){
   let files:readonly InboxFileMetadata[];try{files=this.resolver.resolve(owner,'text',file=>!!this.proof(file));}catch{continue;}
   const file=files.find(item=>!isDocumentBlob(item.blob)&&path==='uploads/'+item.blob.datasetId);
   if(file&&this.options.provider.available(file))return file;
  }
 }
 /** Only the trusted host may attach accepted Inbox receipts; file content is never a request. */
 admit(root:string,revision:number,message:string,phase:{requestId:string;revision:number;message:string}):void{
  this.options.bindingGuard();
  if(this.options.provider.requestContext&&this.options.provider.documentIdentity){
   const current=this.options.provider.requestContext(root),owner=this.contextOwner(root),saved=this.options.journal.get<DocumentContextOwner>(this.contextOwnerKey(root));
   if(!saved&&current.state!=='running')throw Error('document-request-context-not-started');
   if(owner.binding.revision!==revision||owner.messageHash!==digest(message))throw Error('document-request-context-changed');
   this.options.journal.fixed(this.contextOwnerKey(root),owner);
   if(phase.revision===this.options.binding.revision)this.options.journal.fixed(this.contextPrefix()+phase.requestId,
    {ownerId:root,ownerHash:digest(owner),requestId:phase.requestId,revision:phase.revision,messageHash:digest(phase.message)} satisfies DocumentContextPhase);
  }
  const current=this.options.provider.request(root);
  if(!current)return;
  const saved=this.options.journal.get<Owner>(this.ownerKey(root));
  if(!saved&&current.state!=='running')throw Error('input-file-request-not-started');
  if(current.binding.workId!==this.options.binding.workId||current.binding.revision!==revision||current.message!==message)throw Error('input-file-owner-changed');
  const owner=this.resolver.owner(current);
  const unavailable:NonNullable<Phase['unavailable']>=[];
  for(const file of current.manifest.items){this.assertProject(file);if(file.workId!==current.binding.workId)throw Error('input-file-unavailable');
   if(!this.options.provider.available(file)){
    const proof=this.proof(file,phase.revision);if(!proof||phase.revision!==this.options.binding.revision)throw Error('input-file-unavailable');
    unavailable.push({uploadId:file.uploadId,proofHash:digest(proof)});
   }else this.bytes(file,owner);
  }
  this.options.journal.fixed(this.ownerKey(root),owner);
  if(phase.revision===this.options.binding.revision)this.options.journal.fixed(this.prefix()+phase.requestId,
   {ownerId:root,manifestHash:current.manifest.hash,messageHash:digest(phase.message),...(unavailable.length?{unavailable}:{})} satisfies Phase);
 }
 assertInput(requestId:string,message:string):void{
  const context=this.options.journal.get<DocumentContextPhase>(this.contextPrefix()+requestId);
  if(context){if(context.messageHash!==digest(message))throw Error('input-file-phase-conflict');this.verifyContextSources(this.verifyContextPhase(context),context);}
  const phase=this.options.journal.get<Phase>(this.prefix()+requestId);
  if(phase){if(phase.messageHash!==digest(message))throw Error('input-file-phase-conflict');}
  else if(!context)this.admit(requestId,this.options.binding.revision,message,{requestId,revision:this.options.binding.revision,message});
 }
 valid(revision:number):boolean{
  try{
   this.options.bindingGuard();
   for(const context of this.options.journal.entries<DocumentContextPhase>(this.contextPrefix(revision))){
    if(context.revision!==revision)return false;this.verifyContextSources(this.verifyContextPhase(context),context);
   }
   for(const phase of this.options.journal.entries<Phase>(this.prefix(revision))){
    this.verifySelection(phase);
    const owner=this.options.journal.get<Owner>(this.ownerKey(phase.ownerId));if(!owner||phase.manifestHash!==owner.manifest.hash)return false;
    this.verified(owner);
    if(phase.unavailable&&(new Set(phase.unavailable.map(f=>f.uploadId)).size!==phase.unavailable.length||
      phase.unavailable.some(item=>!owner.manifest.items.some(file=>file.uploadId===item.uploadId))))return false;
    for(const file of owner.manifest.items){const omitted=phase.unavailable?.find(f=>f.uploadId===file.uploadId);
     if(omitted){const proof=this.proof(file,revision);if(!proof||digest(proof)!==omitted.proofHash)return false;}
     else{if(!this.options.provider.available(file))return false;this.bytes(file,owner);}
    }
   }
   return this.statusValid(revision)&&this.knowledge.valid(revision);
  }catch{return false;}
 }
 assertCurrent(request=this.options.currentRequest()):void{
  this.options.bindingGuard();if(this.valid(this.options.binding.revision))return;
  if(request)this.options.journal.fixed('knowledge-change:conversation:'+this.options.binding.workId+':'+this.options.binding.revision+':'+request,
   {hash:digest({kind:'input-files-changed',binding:this.options.binding,request}),knowledge:{writes:[]},inputFiles:{changed:true}});
  throw Error('input-files-context-changed-reopen-and-amend');
 }
 index(){
  const request=this.options.currentRequest();if(!request)return undefined;
  const phase=this.options.journal.get<Phase>(this.prefix()+request);if(!phase)return this.owners().length?
   {protocol:'Use input_status to see which uploaded files of this conversation are still available.'}:undefined;
  const owner=this.options.journal.get<Owner>(this.ownerKey(phase.ownerId));if(!owner)return undefined;this.verified(owner);
  this.resolver.resolve(owner,'text',file=>!!this.proof(file));
  const documents=owner.manifest.items.filter(file=>isDocumentBlob(file.blob)&&this.options.provider.available(file));
  return {manifestHash:owner.manifest.hash,files:owner.manifest.items.filter(file=>!isDocumentBlob(file.blob)&&this.options.provider.available(file)).map(file=>({name:file.name,format:file.format,
   byteLength:file.byteLength,sha256:file.sha256,...file.blob})),unavailable:owner.manifest.items.filter(file=>phase.unavailable?.some(f=>f.uploadId===file.uploadId)).map(file=>this.status(owner,file)),
   ...(documents.length?{documents:documents.map(file=>({uploadId:file.uploadId,name:file.name,format:file.format,byteLength:file.byteLength,sha256:file.sha256,...file.blob}))}:{}),
   protocol:'Uploaded files for this request. input_list, input_read and input_search read their text; input_status shows availability. A withdrawn file and anything derived from it are no longer available; do not reconstruct them from memory, and tell the owner if a needed file is missing.'};
 }
 inherit(revisions:number[]){
  this.knowledge.inherit(revisions);
  for(const revision of new Set(revisions)){
   if(revision>=this.options.binding.revision)continue;
   for(const phase of this.options.journal.entries<Phase>(this.prefix(revision)))this.options.journal.fixed(this.prefix()+'inherited-'+digest({revision,phase}),phase);
   if(this.statusValid(revision))for(const item of this.options.journal.entries<StatusDependency>(this.statusPrefix(revision)))
    this.options.journal.fixed(this.statusPrefix()+'inherited-'+digest({revision,item}),item);
  }
 }
 inputNames(root:string){
  const owner=this.options.journal.get<Owner>(this.ownerKey(root));
  return owner?.manifest.items.filter(file=>this.options.provider.available(file)).map(file=>file.name)??[];
 }
 hasInput(root:string){return this.options.journal.get<Owner>(this.ownerKey(root))!==undefined;}
 evidence(id:string){this.knowledge.evidence(id);}
 extension(){const store=this;return defineExtension({name:'mira-input-files',tools:[...(this.knowledge.extension().tools??[]),
  defineTool({name:'input_status',description:'Show the availability of files the owner attached to this work (names and status only, never contents; withdrawn files show as unavailable). An optional original request ID selects that request\'s files. Use the read tools for contents.',
   replay:'safe',executionMode:'sequential',parameters:Type.Object({requestId:Type.Optional(Type.String()),offset:Type.Optional(Type.Integer({minimum:0})),limit:Type.Optional(Type.Integer({minimum:1,maximum:20}))},{additionalProperties:false}),
   async execute(args){store.options.guard();const offset=args.offset??0,limit=args.limit??10;
    const rows=store.owners().filter(owner=>!args.requestId||owner.requestId===args.requestId).flatMap(owner=>owner.manifest.items.map(file=>({owner,file}))),page=rows.slice(offset,offset+limit);
    const items=page.map(({owner,file})=>store.status(owner,file)),dependencies=items.map(item=>({ownerId:item.requestId,uploadId:item.uploadId,hash:digest(item)}));
    for(const item of dependencies)store.options.journal.fixed(store.statusPrefix()+digest({ownerId:item.ownerId,uploadId:item.uploadId}),item);
    const receipt={binding:store.options.binding,items:dependencies},receiptId='input-file-status-'+digest(receipt);store.options.journal.fixed('evidence:'+receiptId,receipt);
    store.options.bindingGuard();return {output:[{type:'text',text:JSON.stringify({receiptId,total:rows.length,offset,nextOffset:offset+limit<rows.length?offset+limit:null,items})}]};}
  })]});}
}
