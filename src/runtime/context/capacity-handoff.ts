import {digest,type MainJournal} from '../main/main-journal.ts';
import type {Binding,WorkAuthority} from '../main/work-authority.ts';
import type {LocalContextCapacity} from '../providers/local-context-budget.ts';
import {storedChangeHash} from '../artifacts/publication-types.ts';

export type CapacityRecoveryPolicy={mode:'host-receipts-v1'};
export type CapacityStopProof={generationPrefix:string;viewHash:string;capacity:LocalContextCapacity};
export type CapacityChange={stopId:string;snapshotId:string;snapshotHash:string};
type Snapshot={schema:'host-capacity-receipts-1';binding:Binding;requestId:string;rootRequestId:string;inputHash:string;environmentHash?:string;
  transcript:string;stopId:string;sourceHashesHash:string|null;semanticHash:string;
  inputs:Array<{revision:number;requestId:string;origin:string;hash:string}>;
  candidates:Array<{id:string;revision:number;state:string;contentHash:string}>;
  checks:Array<{id:string;revision:number;state:string;receiptHash:string}>;
  calls:Array<{id:string;state:string;transportHash:string|null}>};
type Stop=CapacityStopProof&{schema:'local-capacity-stop-1';binding:Binding;requestId:string;inputHash:string;
  executionDrained:true;reservationAbsent:true};
type Checks={id:string;binding:Binding;state:string;publicationId?:string;profileId?:string;profileHash?:string;
  result?:{state?:string;exitCode?:number|null;reason?:string;stdout?:string;stderr?:string}};
const snapshotKey=(workId:string,id:string)=>'capacity-snapshot:'+workId+':'+id;
const stopKey=(workId:string,id:string)=>'capacity-stop:'+workId+':'+id;
function inputs(journal:MainJournal,binding:Binding){return journal.workInputs(binding.workId,binding.revision+1)
  .map(t=>({revision:t.revision,requestId:t.requestId,origin:t.origin,hash:digest(t.message)}));}
function candidates(authority:WorkAuthority,binding:Binding){return authority.publicationHistory(binding.workId)
  .filter(p=>p.revision<=binding.revision).map(row=>{const p=authority.publication(row.id);return {id:p.id,revision:p.binding.revision,
    state:p.state,contentHash:digest({root:p.root,changes:p.changes.map(c=>({path:c.path,beforeHash:c.beforeHash,hash:storedChangeHash(c)}))})};});}
function checks(journal:MainJournal,binding:Binding){return journal.entries<Checks>('checks:'+binding.workId+':')
  .filter(c=>c.binding?.workId===binding.workId&&c.binding.revision<=binding.revision)
  .map(c=>({id:c.id,revision:c.binding.revision,state:c.state,receiptHash:digest(c)}));}
function scopedCalls(journal:MainJournal,binding:Binding){return journal.calls().filter(c=>{
  const b=journal.get<Binding>('call-binding:'+c.id);return b?.workId===binding.workId&&b.revision<=binding.revision;}).map(c=>{
    const transport=journal.get('transport:'+c.id);return {...c,transportHash:transport===undefined?null:digest(transport)};});}

export function validateCapacityRecovery(value:unknown):CapacityRecoveryPolicy{
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==1||
    (value as CapacityRecoveryPolicy).mode!=='host-receipts-v1')throw Error('invalid-local-capacity-recovery');
  return {mode:'host-receipts-v1'};
}
/** Recover a drained stop whose snapshot/plan had not committed before restart. */
export function retainedCapacityStop(journal:MainJournal,binding:Binding,requestId:string,message:string):CapacityStopProof|undefined{
  const stop=journal.entries<Stop>('capacity-stop:'+binding.workId+':').findLast(s=>s.schema==='local-capacity-stop-1'&&
    digest(s.binding)===digest(binding)&&s.requestId===requestId&&s.inputHash===digest(message)&&s.executionDrained&&s.reservationAbsent);
  return stop?{generationPrefix:stop.generationPrefix,viewHash:stop.viewHash,capacity:stop.capacity}:undefined;
}
/** Host-only provenance. No inferred task summary, product edits or new authority. */
export function recordCapacityHandoff(o:{journal:MainJournal;authority:WorkAuthority;binding:Binding;requestId:string;
  rootRequestId:string;message:string;proof:CapacityStopProof;transcript:string;sourceHashesHash:string|null;assertSafe:()=>void}):CapacityChange|undefined{
  const {journal,authority,binding,proof}=o;
  authority.assertCurrent(binding);
  if(proof.capacity.state!=='blocked'||proof.capacity.inputTokens===null||proof.capacity.inputTokens<=proof.capacity.hardInputCap||
    !/^[a-f0-9]{64}$/.test(proof.viewHash)||!proof.generationPrefix||
    journal.calls().some(c=>c.id.startsWith(proof.generationPrefix)))throw Error('capacity-stop-not-proved-unsent');
  const input=journal.get<{message:string}>('input:conversation:'+binding.workId+':'+binding.revision+':'+o.requestId);
  if(input?.message!==o.message)throw Error('capacity-input-conflict');
  const stop:Stop={schema:'local-capacity-stop-1',binding,requestId:o.requestId,inputHash:digest(o.message),...proof,
    executionDrained:true,reservationAbsent:true};
  const stopId='stop-'+digest(stop);journal.fixed(stopKey(binding.workId,stopId),stop);
  o.assertSafe();
  // A fresh packet that cannot fit is not a reason to rotate another empty context.
  const calls=scopedCalls(journal,binding);
  const refuse=(reason:string)=>{journal.fixed('capacity-recovery-decision:conversation:'+binding.workId+':'+binding.revision+':'+o.requestId,{reason});return undefined;};
  if(!calls.some(c=>c.state==='completed'&&journal.get<Binding>('call-binding:'+c.id)?.revision===binding.revision))return refuse('fresh-packet-does-not-fit');
  const snapshot:Snapshot={schema:'host-capacity-receipts-1',binding,requestId:o.requestId,rootRequestId:o.rootRequestId,inputHash:stop.inputHash,
    transcript:o.transcript,stopId,sourceHashesHash:o.sourceHashesHash,
    semanticHash:'',inputs:inputs(journal,binding),candidates:candidates(authority,binding),checks:checks(journal,binding),calls};
  const semanticCandidates=[...new Set(snapshot.candidates.map(c=>digest({contentHash:c.contentHash,
    state:c.state==='staged'||c.state==='discarded'?'unpublished':c.state})))].sort();
  // Preserve raw receipts above. Only recognized TAP timing lines and wrapper
  // IDs/timestamps are omitted from the progress comparison, never from recall.
  const stableOutput=(s:string|undefined)=>(s??'').replace(/^# duration_ms [0-9.]+\r?$/gm,'# duration_ms [timing]');
  const semanticChecks=[...new Set(journal.entries<Checks>('checks:'+binding.workId+':').filter(c=>c.binding?.revision<=binding.revision)
    .map(c=>digest({candidate:snapshot.candidates.find(p=>p.id===c.publicationId)?.contentHash??null,
      profile:c.profileHash??c.profileId,state:c.state,result:c.result?{state:c.result.state,exitCode:c.result.exitCode,
        reason:c.result.reason,stdout:stableOutput(c.result.stdout),stderr:stableOutput(c.result.stderr)}:null})))].sort();
  snapshot.semanticHash=digest({rootRequestId:snapshot.rootRequestId,
    ownerInputs:snapshot.inputs.filter(input=>input.origin==='user'),source:snapshot.sourceHashesHash,
    candidates:semanticCandidates,checks:semanticChecks});
  // Calls/thoughts and fresh IDs alone are not substantive recovery progress.
  if(journal.entries<Snapshot>('capacity-snapshot:'+binding.workId+':').some(s=>s.rootRequestId===snapshot.rootRequestId&&s.semanticHash===snapshot.semanticHash))return refuse('same-evidence-no-progress');
  const snapshotHash=digest(snapshot),snapshotId='snapshot-'+snapshotHash;
  const change={stopId,snapshotId,snapshotHash};
  journal.fixedBatch([[snapshotKey(binding.workId,snapshotId),snapshot],
    ['context-change:conversation:'+binding.workId+':'+binding.revision+':'+o.requestId,{hash:snapshotHash,capacity:change}]]);
  authority.assertCurrent(binding);return change;
}

export function validateCapacityHandoff(o:{journal:MainJournal;authority:WorkAuthority;binding:Binding;change:CapacityChange;
  fromRevision:number;sourceHashesHash?:string|null}):Snapshot{
  const {journal,authority,binding,change}=o;authority.assertCurrent(binding);
  const snapshot=journal.get<Snapshot>(snapshotKey(binding.workId,change.snapshotId));
  const stop=journal.get<Stop>(stopKey(binding.workId,change.stopId));
  if(!snapshot||digest(snapshot)!==change.snapshotHash||change.snapshotId!=='snapshot-'+change.snapshotHash||
    snapshot.schema!=='host-capacity-receipts-1'||snapshot.binding.workId!==binding.workId||snapshot.binding.revision!==o.fromRevision||
    snapshot.stopId!==change.stopId||!stop||change.stopId!=='stop-'+digest(stop)||
    stop.schema!=='local-capacity-stop-1'||digest(stop.binding)!==digest(snapshot.binding)||stop.requestId!==snapshot.requestId||
    stop.inputHash!==snapshot.inputHash||stop.capacity.state!=='blocked'||!stop.reservationAbsent||!stop.executionDrained||
    journal.calls().some(c=>c.id.startsWith(stop.generationPrefix)))throw Error('capacity-handoff-evidence-changed');
  const oldBinding=snapshot.binding;
  if(digest(inputs(journal,oldBinding))!==digest(snapshot.inputs)||
    digest(checks(journal,oldBinding))!==digest(snapshot.checks)||
    digest(scopedCalls(journal,oldBinding))!==digest(snapshot.calls))throw Error('capacity-handoff-evidence-changed');
  const actual=candidates(authority,oldBinding);
  if(actual.length!==snapshot.candidates.length||snapshot.candidates.some((c,i)=>{
    const now=actual[i];return !now||c.id!==now.id||c.contentHash!==now.contentHash||c.revision!==now.revision||
      (c.state!==now.state&&!(c.state==='staged'&&now.state==='discarded'));}))throw Error('capacity-handoff-evidence-changed');
  if(o.sourceHashesHash!==undefined&&o.sourceHashesHash!==snapshot.sourceHashesHash)throw Error('capacity-handoff-current-sources-changed');
  return snapshot;
}

/** Only metadata; historical source contents remain behind normal scoped tools. */
export function capacityHandoffView(snapshot:Snapshot){return {schema:snapshot.schema,snapshotId:'snapshot-'+digest(snapshot),
  fromRevision:snapshot.binding.revision,sourceCount:snapshot.inputs.length,candidateCount:snapshot.candidates.length,
  checkCount:snapshot.checks.length,semanticCompletenessProven:false,
  protocol:'Fresh context after the earlier one filled. The owner\'s requests and corrections are in the conversation history (find_work_history). Read the current files with read_files, then do what is still missing; never resend a request whose outcome is unknown.'};}
