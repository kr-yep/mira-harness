import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {KnowledgeBase} from './knowledge-base.ts';
import {decodeTextUpload,type DecodePolicy} from './input-file-format.ts';
import {decodePdfUpload,validateDocumentInputPolicy} from '../documents/document-input-format.ts';
import {DocumentBlobStore} from '../documents/document-blob-store.ts';
import {digest} from '../main/main-journal.ts';
import type {Binding,InputWithdrawalProof} from '../main/work-authority.ts';
import {isDocumentBlob,assertInboxFileMetadata,type ServiceInbox,type InboxFileMetadata,type InboxAttachmentManifest,type ConversationProject} from '../main/service-inbox.ts';

export type InputFileOwner={requestId:string;binding:Binding;message:string;state:string;manifest:InboxAttachmentManifest};
export type DocumentRequestContext={requestId:string;conversation:string;binding:Binding;message:string;state:string;project?:ConversationProject};
/** Trusted host contract: descriptors are receipts, never caller-selected OS paths. */
export type InputFileProvider={identity:string;storeDirectory:string;projectId:string;documentIdentity?:string;
 requestContext?:(id:string)=>DocumentRequestContext;
 request:(id:string)=>InputFileOwner|undefined;
 available:(file:InboxFileMetadata)=>boolean;
 withdrawal?:(file:InboxFileMetadata)=>InputWithdrawalProof|undefined;
 read:(file:InboxFileMetadata)=>Buffer};
const metadata=(file:InboxFileMetadata&{status?:string;revision?:number})=>{
 const {status:_,revision:__,...value}=file;return value;
};
/** Passive identity calculation shared by intake construction and stopped-host migration. */
export function inputFileProfile(options:{directory:string;workId:string;policy:DecodePolicy}){
 if(!/^[\w-]{1,120}$/.test(options.workId))throw Error('invalid-input-file-work');
 if(typeof options.directory!=='string'||!options.directory.trim())throw Error('invalid-input-file-directory');
 if(!options.policy||!Array.isArray(options.policy.allowedExtensions)||!options.policy.allowedExtensions.length)throw Error('invalid-input-file-policy');
 decodeTextUpload({name:'policy'+options.policy.allowedExtensions[0],dataBase64:''},options.policy,false);
 if(options.policy.maxBytes>4*1024*1024)throw Error('input-file-policy-exceeds-knowledge-storage');
 const storeDirectory=join(resolve(options.directory),'.knowledge','input-files'),projectId='i-'+digest({workId:options.workId});
 return {storeDirectory,projectId,identity:digest({kind:'private-input-files',version:1,workId:options.workId,storeDirectory,projectId,policy:options.policy})};
}
/** Separate opt-in document owner; never changes the legacy text profile v1. */
export function documentInputProfile(options:{directory:string;workId:string;policy:{maxBytes:number}}){
 validateDocumentInputPolicy(options.policy);
 if(typeof options.directory!=='string'||!options.directory.trim()||!/^[\w-]{1,120}$/.test(options.workId))throw Error('invalid-document-input-work');
 const storeDirectory=join(resolve(options.directory),'.documents','input-files'),projectId='d-'+digest({workId:options.workId});
 return {storeDirectory,projectId,identity:digest({kind:'private-document-inputs',version:1,workId:options.workId,storeDirectory,projectId,policy:options.policy})};
}

/** Raw bytes have one Knowledge owner. Inbox transactions own admission, not duplicate bytes. */
export class InputFileStore{
 readonly storeDirectory:string;
 readonly projectId:string;
 readonly base:KnowledgeBase;
 readonly identity:string;
 readonly documentIdentity?:string;
 private readonly documents?:DocumentBlobStore;
 private readonly documentPolicy?:{maxBytes:number};
 private readonly policy:DecodePolicy;
 private readonly inbox:ServiceInbox;
 private readonly workId:string;
 constructor(options:{directory:string;workId:string;inbox:ServiceInbox;policy:DecodePolicy;documentPolicy?:{maxBytes:number}}){
  const profile=inputFileProfile(options);
  this.policy=structuredClone(options.policy);this.inbox=options.inbox;this.workId=options.workId;
  this.storeDirectory=profile.storeDirectory;this.projectId=profile.projectId;this.identity=profile.identity;
  this.base=new KnowledgeBase(this.storeDirectory,this.projectId);
  if(options.documentPolicy!==undefined){
   const document=documentInputProfile({directory:options.directory,workId:options.workId,policy:options.documentPolicy});
   this.documentPolicy=structuredClone(options.documentPolicy);this.documentIdentity=document.identity;
   this.documents=new DocumentBlobStore({directory:join(document.storeDirectory,document.projectId),projectId:document.projectId,maxBytes:options.documentPolicy.maxBytes});
  }
 }
 private conversation(id:string){const chat=this.inbox.conversation(id);if(chat.workId!==this.workId)throw Error('input-file-work-mismatch');return chat;}
 upload(conversationId:string,clientUploadId:string,value:unknown){
  this.conversation(conversationId);if(!/^[\w-]{1,120}$/.test(clientUploadId)||['__proto__','prototype','constructor'].includes(clientUploadId))throw Error('invalid-file-id');
  const uploadName=value&&typeof value==='object'?Object.getOwnPropertyDescriptor(value,'name')?.value:undefined;
  if(typeof uploadName==='string'&&uploadName.toLowerCase().endsWith('.pdf')){
   if(!this.documentPolicy||!this.documents||!this.documentIdentity)throw Error('unsupported-input-file-format');
   const decoded=decodePdfUpload(value,this.documentPolicy),id='u-'+digest({conversationId,clientUploadId});
   const source=this.documents.put({id,name:decoded.name,bytes:decoded.bytes,policyHash:this.documentIdentity});
   const bytes=this.documents.read({id,hash:source.hash,policyHash:source.policyHash});
   if(bytes.length!==decoded.bytes.length||source.hash!==decoded.hash)throw Error('input-file-byte-identity-conflict');
   return this.inbox.registerFileDraft({conversationId,clientUploadId,name:decoded.name,format:decoded.format,observedMediaType:decoded.observedMediaType,
    sha256:decoded.hash,byteLength:bytes.length,blob:{kind:'document',id,version:1,hash:decoded.hash,policyHash:this.documentIdentity}});
  }
  const decoded=decodeTextUpload(value,this.policy,false),datasetId='u-'+digest({conversationId,clientUploadId}),sourceId='file';
  const source=this.base.metadata(datasetId).find(item=>item.sourceId===sourceId),path='uploads/'+datasetId;
  // A failed Inbox transaction may leave an orphan blob. Retry can reuse it, never overwrite it.
  if(source){
   if(source.hash!==decoded.hash||source.path!==path||source.originPath!==decoded.name||source.status!=='included'||source.version!==1)throw Error('file-draft-conflict');
  }else this.base.register({datasetId,sourceId,path,bytes:decoded.bytes,originPath:decoded.name,immutablePath:true,expectedRevision:0});
  const bytes=this.base.readSourceBytes({datasetId,sourceId,version:1,hash:decoded.hash,permittedSourceIds:[sourceId]});
  if(bytes.length!==decoded.bytes.length)throw Error('input-file-byte-length-conflict');
  return this.inbox.registerFileDraft({conversationId,clientUploadId,name:decoded.name,format:decoded.format,observedMediaType:decoded.observedMediaType,
   sha256:decoded.hash,byteLength:bytes.length,blob:{datasetId,sourceId,version:1,hash:decoded.hash}});
 }
 private current(file:InboxFileMetadata){
  try{assertInboxFileMetadata(file);}catch{throw Error('input-file-unavailable');}
  const chat=this.conversation(file.conversationId),current=this.inbox.fileDraft(chat.id,file.uploadId);
  if(current.status!=='accepted'||this.inbox.fileWithdrawalForUpload(chat.id,file.uploadId)||
    digest(metadata(current))!==digest(file)||file.workId!==this.workId)throw Error('input-file-unavailable');
  return current;
 }
 private raw(file:InboxFileMetadata):Buffer{
  if(isDocumentBlob(file.blob)){
   if(!this.documents)throw Error('document-input-provider-unavailable');
   const source=this.documents.inspect(file.blob.id);
   if(!source||source.name!==file.name||source.version!==file.blob.version||source.byteLength!==file.byteLength)throw Error('input-file-byte-identity-conflict');
   return this.documents.read({id:file.blob.id,hash:file.blob.hash,policyHash:file.blob.policyHash});
  }
  return this.base.readSourceBytes({...file.blob,permittedSourceIds:[file.blob.sourceId]});
 }
 /** Human preview of an exact draft/accepted version, never model admission. */
 assertPreviewCurrent(conversationId:string,preview:{uploadId:string;sha256:string;revision:number;status:string}){
  this.conversation(conversationId);const file=this.inbox.fileDraft(conversationId,preview.uploadId);
  if(file.sha256!==preview.sha256||file.revision!==preview.revision||file.status!==preview.status||
    !['draft','accepted'].includes(file.status)||this.inbox.fileWithdrawalForUpload(conversationId,file.uploadId))throw Error('input-file-unavailable');
  const bytes=this.raw(file);if(bytes.length!==file.byteLength||createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw Error('input-file-unavailable');
 }
 /** Human preview of an exact draft/accepted version, never model admission. */
 preview(conversationId:string,uploadId:string,sha256:string,revision:number,offset=0){
  this.conversation(conversationId);const file=this.inbox.fileDraft(conversationId,uploadId);
  if(file.sha256!==sha256||file.revision!==revision)throw Error('file-revision-conflict');
  if(!['draft','accepted'].includes(file.status)||this.inbox.fileWithdrawalForUpload(conversationId,uploadId))throw Error('input-file-unavailable');
  if(!Number.isSafeInteger(offset)||offset<0)throw Error('invalid-file-preview-query');
  const bytes=this.raw(file);
  if(bytes.length!==file.byteLength||createHash('sha256').update(bytes).digest('hex')!==sha256)throw Error('input-file-byte-identity-conflict');
  if(isDocumentBlob(file.blob)){
   this.assertPreviewCurrent(conversationId,{uploadId,sha256,revision,status:file.status});
   return {uploadId:file.uploadId,name:file.name,sha256:file.sha256,revision:file.revision,status:file.status,byteLength:file.byteLength,
    format:'.pdf',validation:'header-only',parserValidated:false};
  }
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes),page=text.slice(offset,offset+16000);
  const current=this.inbox.fileDraft(conversationId,uploadId);
  if(digest(current)!==digest(file)||this.inbox.fileWithdrawalForUpload(conversationId,uploadId))throw Error('input-file-unavailable');
  return {uploadId:current.uploadId,name:current.name,sha256:current.sha256,revision:current.revision,status:current.status,byteLength:current.byteLength,
   offset,totalChars:text.length,text:page,nextOffset:offset+page.length<text.length?offset+page.length:null};
 }
 /** Trusted host withdrawal of the exact immutable source. Keeps all original bytes. */
 withdraw(file:InboxFileMetadata,operationId:string){
  const chat=this.conversation(file.conversationId),current=this.inbox.fileDraft(chat.id,file.uploadId),intent=this.inbox.fileWithdrawal(operationId);
  if(!intent||intent.uploadId!==file.uploadId||intent.workId!==this.workId||intent.sha256!==file.sha256||
    digest(metadata(current))!==digest(file))throw Error('input-file-withdrawal-conflict');
  assertInboxFileMetadata(file);
  if(isDocumentBlob(file.blob)){
   if(!this.documents)throw Error('document-input-provider-unavailable');
   const source=this.documents.inspect(file.blob.id);
   if(!source||source.name!==file.name||source.version!==file.blob.version||source.byteLength!==file.byteLength)throw Error('input-file-withdrawal-source-conflict');
   this.documents.withdraw({id:file.blob.id,hash:file.sha256,policyHash:file.blob.policyHash,evidence:'Owner withdrawal '+operationId});return;
  }
  const blob=file.blob,source=this.base.metadata(blob.datasetId).find(item=>item.sourceId===blob.sourceId);
  if(!source||source.hash!==file.sha256||source.version!==file.blob.version)throw Error('input-file-withdrawal-source-conflict');
  if(source.status==='withdrawn')return;
  if(source.status!=='included')throw Error('input-file-withdrawal-source-conflict');
  this.base.withdraw(file.blob.datasetId,file.blob.sourceId,'Owner withdrawal '+operationId);
 }
 forMain():InputFileProvider{
  return {identity:this.identity,storeDirectory:this.storeDirectory,projectId:this.projectId,
   ...(this.documentIdentity?{documentIdentity:this.documentIdentity,requestContext:(id:string)=>{
    const request=this.inbox.get(id),chat=this.conversation(request.conversationId);
    if(request.binding.workId!==this.workId)throw Error('input-file-work-mismatch');
    return {requestId:request.id,conversation:request.conversationId,binding:request.binding,message:request.message,state:request.state,
     ...(chat.project?{project:chat.project}:{})};}}:{}),
   request:(id)=>{const request=this.inbox.get(id);if(request.binding.workId!==this.workId)throw Error('input-file-work-mismatch');
    this.conversation(request.conversationId);if(!request.attachmentManifest)return undefined;
    return {requestId:request.id,binding:request.binding,message:request.message,state:request.state,manifest:request.attachmentManifest};},
   available:(file)=>{try{this.current(file);if(isDocumentBlob(file.blob))this.raw(file);return true;}catch{return false;}},
   withdrawal:(file)=>{
    const chat=this.conversation(file.conversationId),current=this.inbox.fileDraft(chat.id,file.uploadId),intent=this.inbox.fileWithdrawalForUpload(chat.id,file.uploadId);
    if(current.status!=='withdrawn'||digest(metadata(current))!==digest(file)||!intent||intent.state!=='completed'||!intent.proof||
      intent.workId!==this.workId||intent.sha256!==file.sha256)return undefined;
    return {operationId:intent.operationId,workId:intent.workId,uploadId:file.uploadId,sha256:file.sha256,...intent.proof};},
   read:(file)=>{this.current(file);const bytes=this.raw(file);
    this.current(file);if(bytes.length!==file.byteLength||file.blob.hash!==file.sha256)throw Error('input-file-byte-length-conflict');return bytes;}};
 }
 close(){this.documents?.close();}
}
