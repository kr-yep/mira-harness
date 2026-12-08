import {createHash} from 'node:crypto';
import {digest} from './main-journal.ts';
import {assertInboxAttachmentManifest,isDocumentBlob,type InboxFileMetadata,type InboxAttachmentManifest,type ConversationProject} from './service-inbox.ts';
import type {InputFileProvider,InputFileOwner} from '../knowledge/input-file-store.ts';
import type {Binding} from './work-authority.ts';

export type AcceptedInputOwner={identity:string;requestId:string;binding:Binding;messageHash:string;manifest:InboxAttachmentManifest;
  documentIdentity?:string};
/** Full ordered manifest authority first, adapter filtering second. No paths or
 * source bytes can grant their own request/project admission. Legacy owner bytes
 * remain identical when there are no document items. */
export class AcceptedInputResolver{
  private readonly provider:InputFileProvider;private readonly workId:string;private readonly project:ConversationProject|undefined;
  constructor(options:{provider:InputFileProvider;workId:string;project?:ConversationProject}){
    this.provider=options.provider;this.workId=options.workId;this.project=options.project;
    if(options.provider.documentIdentity!==undefined&&!/^[a-f0-9]{64}$/.test(options.provider.documentIdentity))throw Error('invalid-document-input-provider');
  }
  verify(owner:AcceptedInputOwner):InputFileOwner{
    // Settings may change between turns (size limits, state folder); a stored upload stays readable as long as it is the same request.
    if(owner.binding.workId!==this.workId)throw Error('input-file-owner-changed');
    assertInboxAttachmentManifest(owner.manifest);
    const current=this.provider.request(owner.requestId);
    if(!current||current.requestId!==owner.requestId||digest(current.binding)!==digest(owner.binding)||digest(current.message)!==owner.messageHash||
      JSON.stringify(current.manifest)!==JSON.stringify(owner.manifest))throw Error('input-file-owner-changed');
    assertInboxAttachmentManifest(current.manifest);
    const documents=current.manifest.items.some(file=>isDocumentBlob(file.blob));
    if(documents&&!this.provider.documentIdentity)throw Error('document-input-provider-unavailable');
    for(const file of current.manifest.items){
      if(file.workId!==this.workId||file.project?.id!==this.project?.id||file.project?.profileHash!==this.project?.profileHash)throw Error('input-file-project-mismatch');
    }
    return current;
  }
  owner(current:InputFileOwner):AcceptedInputOwner{
    const owner:AcceptedInputOwner={identity:this.provider.identity,requestId:current.requestId,binding:current.binding,
      messageHash:digest(current.message),manifest:current.manifest,
      ...(current.manifest.items.some(file=>isDocumentBlob(file.blob))?{documentIdentity:this.provider.documentIdentity}:{})};
    this.verify(owner);return owner;
  }
  private bytes(file:InboxFileMetadata):Buffer{
    if(isDocumentBlob(file.blob)&&!this.provider.documentIdentity)throw Error('document-input-provider-unavailable');
    const bytes=this.provider.read(file);
    if(!Buffer.isBuffer(bytes)||bytes.length!==file.byteLength||createHash('sha256').update(bytes).digest('hex')!==file.sha256||file.blob.hash!==file.sha256)
      throw Error('input-file-byte-identity-conflict');
    return bytes;
  }
  /** Omitted sources require a host-verified withdrawal proof supplied by caller. */
  resolve(owner:AcceptedInputOwner,kind:'text'|'document',omitted:(file:InboxFileMetadata)=>boolean=()=>false):readonly InboxFileMetadata[]{
    const current=this.verify(owner);
    // Check the entire mixed source set, including bytes, before narrowing kind.
    // One read per file. available() reads and verifies the same bytes, so it is consulted only to
    // choose the error after a failed read; the outcome matches checking it first.
    for(const file of current.manifest.items){if(omitted(file))continue;
      try{this.bytes(file);}catch(error){if(!this.provider.available(file))throw Error('input-file-unavailable');throw error;}
    }
    this.verify(owner);
    return current.manifest.items.filter(file=>!omitted(file)&&(isDocumentBlob(file.blob)?'document':'text')===kind);
  }
  read(owner:AcceptedInputOwner,uploadId:string,omitted:(file:InboxFileMetadata)=>boolean=()=>false):Buffer{
    const current=this.verify(owner),file=current.manifest.items.find(file=>file.uploadId===uploadId);
    if(!file)throw Error('input-file-outside-manifest');
    const files=this.resolve(owner,isDocumentBlob(file.blob)?'document':'text',omitted);
    if(!files.some(item=>item.uploadId===uploadId))throw Error('input-file-unavailable');
    const bytes=this.bytes(file);this.verify(owner);return bytes;
  }
}
