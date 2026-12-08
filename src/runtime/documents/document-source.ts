import type {Binding} from '../main/work-authority.ts';

/** An uploaded PDF as the input-file side knows it: which conversation, project and request accepted it. */
export type DocumentOwner={kind:'accepted';conversation:string;projectId:string;projectProfileHash:string;uploadId:string;rootRequestId:string;
  manifestHash:string;inputIdentity:string;documentIdentity:string};
/** What the input-file side needs to hand over the bytes of one accepted PDF. */
export type DocumentSourceSpec={binding:Binding;owner:DocumentOwner;rawSha256:string};
