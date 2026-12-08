import { DatabaseSync } from 'node:sqlite';
import {createHash} from 'node:crypto';
import type { Publication, PublicationPlan, PublicationState } from '../artifacts/publication-types.ts';

export type Work = { id: string; revision: number; state: 'active' | 'cancelled' };
export type Binding = { workId: string; revision: number };
export type InputWithdrawalProof={operationId:string;workId:string;uploadId:string;sha256:string;
  transitionId:string;fromRevision:number;toRevision:number};
type Request = { fingerprint: string; response: string | null };
type UnsentReservation = { period: string; task: string; maxCostMicros: number; evidence: string };

function identifier(value: string): void {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error('invalid-id');
}
function revision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('invalid-revision');
}

/** Product authority, separate from Durable's task/transcript storage. Trusted host API, not an OS sandbox. */
export class WorkAuthority {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    try {
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
      if (![0,1,2,3,4,5,6].includes(Number(version))) throw new Error('unsupported-work-schema');
      this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS mira_works (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mira_bindings (
        conversation TEXT PRIMARY KEY, workId TEXT NOT NULL REFERENCES mira_works(id), revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mira_requests (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT
      );
      CREATE TABLE IF NOT EXISTS mira_request_presend (
        request TEXT PRIMARY KEY REFERENCES mira_requests(id), nonce TEXT NOT NULL, unsent TEXT
      );
      CREATE TABLE IF NOT EXISTS mira_publications (
        id TEXT PRIMARY KEY, workId TEXT NOT NULL REFERENCES mira_works(id), revision INTEGER NOT NULL,
        plan TEXT NOT NULL, state TEXT NOT NULL, evidence TEXT
      );
      CREATE TABLE IF NOT EXISTS mira_file_owners (
        path TEXT PRIMARY KEY, publication TEXT NOT NULL REFERENCES mira_publications(id)
      );
      CREATE TABLE IF NOT EXISTS mira_request_bindings (
        request TEXT PRIMARY KEY REFERENCES mira_requests(id), workId TEXT NOT NULL REFERENCES mira_works(id),
        revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mira_request_decisions (
        request TEXT PRIMARY KEY REFERENCES mira_requests(id), outcome TEXT NOT NULL, evidence TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mira_provider_responses (
        request TEXT PRIMARY KEY REFERENCES mira_requests(id), response TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mira_context_transitions (
        id TEXT PRIMARY KEY,workId TEXT NOT NULL,fromRevision INTEGER NOT NULL,toRevision INTEGER NOT NULL,
        UNIQUE(workId,fromRevision));
      CREATE TABLE IF NOT EXISTS mira_input_withdrawals (
        operationId TEXT PRIMARY KEY,proof TEXT NOT NULL);
      PRAGMA user_version=6;
      `);
    } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  create(id: string): Work {
    identifier(id);
    return this.transaction(()=>{
      this.db.prepare("INSERT OR IGNORE INTO mira_works VALUES (?,1,'active')").run(id);
      return this.get(id);
    });
  }

  get(id: string): Work {
    identifier(id);
    const row = this.db.prepare('SELECT * FROM mira_works WHERE id=?').get(id);
    if (!row) throw new Error('unknown-work');
    if (typeof row.id !== 'string' || typeof row.revision !== 'number' || (row.state !== 'active' && row.state !== 'cancelled')) throw new Error('invalid-stored-work');
    revision(row.revision);
    return { id: row.id, revision: row.revision, state: row.state };
  }

  amend(id: string, expectedRevision: number): Work {
    return this.change(id, expectedRevision, 'active');
  }
  /** Exactly-once context rotation. A duplicate operation never advances a second time. */
  amendContext(id:string,expectedRevision:number,operationId:string):Work{
    identifier(id);identifier(operationId);revision(expectedRevision);
    if(expectedRevision===Number.MAX_SAFE_INTEGER)throw Error('revision-overflow');
    return this.transaction(()=>{
      const old=this.contextTransition(operationId);
      if(old){
        if(old.workId!==id||old.fromRevision!==expectedRevision)throw Error('context-transition-conflict');
        this.assertCurrent({workId:id,revision:old.toRevision});return this.get(id);
      }
      this.assertCurrent({workId:id,revision:expectedRevision});
      this.db.prepare('UPDATE mira_works SET revision=revision+1 WHERE id=?').run(id);
      this.db.prepare('INSERT INTO mira_context_transitions VALUES (?,?,?,?)').run(operationId,id,expectedRevision,expectedRevision+1);
      return this.get(id);
    });
  }
  contextTransition(id:string):{id:string;workId:string;fromRevision:number;toRevision:number}|undefined{
    identifier(id);return this.db.prepare('SELECT * FROM mira_context_transitions WHERE id=?').get(id) as
      {id:string;workId:string;fromRevision:number;toRevision:number}|undefined;
  }
  inputWithdrawal(operationId:string):InputWithdrawalProof|undefined{
    identifier(operationId);const row=this.db.prepare('SELECT proof FROM mira_input_withdrawals WHERE operationId=?').get(operationId);
    return row?JSON.parse(String(row.proof)) as InputWithdrawalProof:undefined;
  }
  /** Trusted source fence under the SAME writer transaction as filesystem publication.
   * The Inbox intent must already be durable. This commit makes the previous binding stale;
   * an earlier applying transaction may finish first, but none starts after this fence.
   * Neither known/unknown effects nor model usage are cleared or retried.
   */
  fenceInputWithdrawal(binding:Binding,input:{operationId:string;uploadId:string;sha256:string}):InputWithdrawalProof{
    identifier(input.operationId);identifier(input.uploadId);identifier(binding.workId);revision(binding.revision);
    if(!/^[a-f0-9]{64}$/.test(input.sha256)||input.operationId.length>120)throw Error('invalid-input-withdrawal');
    return this.transaction(()=>{
      const old=this.inputWithdrawal(input.operationId);
      if(old){
        if(old.workId!==binding.workId||old.uploadId!==input.uploadId||old.sha256!==input.sha256)throw Error('input-withdrawal-conflict');
        const transition=this.contextTransition(old.transitionId);
        if(!transition||transition.workId!==old.workId||transition.fromRevision!==old.fromRevision||transition.toRevision!==old.toRevision)
          throw Error('input-withdrawal-fence-unverified');
        return old;
      }
      this.assertCurrent(binding);if(binding.revision===Number.MAX_SAFE_INTEGER)throw Error('revision-overflow');
      const proof:InputWithdrawalProof={operationId:input.operationId,workId:binding.workId,uploadId:input.uploadId,sha256:input.sha256,
        transitionId:'input-withdraw-'+createHash('sha256').update(input.operationId).digest('hex'),fromRevision:binding.revision,toRevision:binding.revision+1};
      this.db.prepare('UPDATE mira_works SET revision=revision+1 WHERE id=?').run(binding.workId);
      this.db.prepare('INSERT INTO mira_context_transitions VALUES (?,?,?,?)').run(proof.transitionId,proof.workId,proof.fromRevision,proof.toRevision);
      this.db.prepare('INSERT INTO mira_input_withdrawals VALUES (?,?)').run(proof.operationId,JSON.stringify(proof));
      return proof;
    });
  }
  /** Unsent input may cross automatic context rotations, never an explicit user amendment. */
  contextDescendsFrom(workId:string,fromRevision:number,toRevision:number):boolean{
    identifier(workId);revision(fromRevision);revision(toRevision);
    if(fromRevision>toRevision)return false;
    const rows=this.db.prepare('SELECT fromRevision,toRevision FROM mira_context_transitions WHERE workId=? AND fromRevision>=? AND toRevision<=? ORDER BY fromRevision')
      .all(workId,fromRevision,toRevision);
    let current=fromRevision;for(const row of rows){if(row.fromRevision!==current||row.toRevision!==current+1)return false;current++;}
    return current===toRevision;
  }

  cancel(id: string, expectedRevision: number): Work {
    return this.change(id, expectedRevision, 'cancelled');
  }

  private change(id: string, expectedRevision: number, state: Work['state']): Work {
    identifier(id); revision(expectedRevision);
    if (expectedRevision === Number.MAX_SAFE_INTEGER) throw new Error('revision-overflow');
    return this.transaction(() => {
      const current = this.get(id);
      if (current.revision !== expectedRevision || current.state !== 'active') throw new Error('stale-work');
      this.db.prepare('UPDATE mira_works SET revision=revision+1,state=? WHERE id=?').run(state, id);
      return this.get(id);
    });
  }

  /** Each execution conversation stays bound to the requirements that created it. */
  bind(conversation: string, binding: Binding): void {
    identifier(conversation); identifier(binding.workId); revision(binding.revision);
    this.transaction(() => {
      this.assertCurrent(binding);
      const old = this.db.prepare('SELECT workId,revision FROM mira_bindings WHERE conversation=?').get(conversation);
      if (old && (old.workId !== binding.workId || old.revision !== binding.revision)) throw new Error('binding-conflict');
      this.db.prepare('INSERT OR IGNORE INTO mira_bindings VALUES (?,?,?)').run(conversation, binding.workId, binding.revision);
    });
  }

  /** Documents converted by earlier versions are listed in an old table that is still read, never written.
   * An adoption id (document-adoption-...) names the conversion it reused. */
  legacyDocuments(workId:string):{id:string;originalPages:number[];rootRequestId:string|null}[]{
    identifier(workId);
    try{
      return this.db.prepare('SELECT id,spec FROM mira_document_effects WHERE workId=? AND bundle IS NOT NULL ORDER BY rowid').all(workId).map(row=>{
        const spec=JSON.parse(String(row.spec)) as {originalPages:number[];owner:{rootRequestId?:string}};
        return {id:String(row.id),originalPages:spec.originalPages,rootRequestId:spec.owner.rootRequestId??null};
      });
    }catch{return [];}
  }
  /** A conversion made by an earlier version: its work, source upload, and whether a withdrawal already revoked it. */
  legacyDocumentOwner(id:string):{workId:string;effectId:string;uploadId:string;rootRequestId:string|undefined;revoked:boolean}|undefined{
    let effectId=id,revoked=false;
    try{
      const adoption=this.db.prepare('SELECT sourceEffectId,visibility FROM mira_document_adoptions WHERE id=?').get(id);
      if(adoption){effectId=String(adoption.sourceEffectId);revoked=adoption.visibility==='revoked';}
    }catch{/* No adoption table: nothing was adopted here. */}
    try{
      const effect=this.db.prepare('SELECT workId,uploadId,visibility,spec FROM mira_document_effects WHERE id=?').get(effectId);
      if(!effect)return undefined;
      let rootRequestId:string|undefined;
      try{const value=JSON.parse(String(effect.spec))?.owner?.rootRequestId;if(typeof value==='string')rootRequestId=value;}catch{/* unreadable spec: no source, so unreadable */}
      return {workId:String(effect.workId),effectId,uploadId:String(effect.uploadId),rootRequestId,revoked:revoked||effect.visibility==='revoked'};
    }catch{return undefined;}
  }

  current(conversation: string): Binding {
    const binding = this.db.prepare('SELECT workId,revision FROM mira_bindings WHERE conversation=?').get(conversation);
    if (!binding) throw new Error('unbound-conversation');
    if (typeof binding.workId !== 'string' || typeof binding.revision !== 'number') throw new Error('invalid-stored-binding');
    revision(binding.revision);
    const result = { workId: binding.workId, revision: binding.revision };
    this.assertCurrent(result);
    return result;
  }

  assertCurrent(binding: Binding): void {
    const work = this.get(binding.workId);
    if (work.state !== 'active' || work.revision !== binding.revision) throw new Error('stale-work');
  }


  request(id: string, fingerprint: string): Request | undefined {
    const row = this.db.prepare('SELECT fingerprint,response FROM mira_requests WHERE id=?').get(id) as Request | undefined;
    if (row && row.fingerprint !== fingerprint) throw new Error('request-replay-conflict');
    return row;
  }

  recordIntent(id: string, fingerprint: string, binding: Binding, nonce?: string): void {
    this.transaction(() => {
      this.assertCurrent(binding);
      this.db.prepare('INSERT INTO mira_requests(id,fingerprint) VALUES (?,?)').run(id, fingerprint);
      this.db.prepare('INSERT INTO mira_request_bindings VALUES (?,?,?)').run(id, binding.workId, binding.revision);
      if (nonce !== undefined) {
        identifier(nonce);
        this.db.prepare('INSERT INTO mira_request_presend(request,nonce) VALUES (?,?)').run(id, nonce);
      }
    });
  }

  /** Host-only proof: the caller still owns the synchronous boundary BEFORE transport invocation.
   * A nonce fences an intent that committed before recordIntent threw from an unrelated old intent.
   * Stale/cancelled work may be tombstoned, but never made current by cleanup. */
  recordNotDispatched(id: string, fingerprint: string, binding: Binding, nonce: string,
    reservation: { period: string; task: string; maxCostMicros: number }): UnsentReservation {
    identifier(id); identifier(nonce); identifier(binding.workId); revision(binding.revision);
    if (reservation.task !== binding.workId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(reservation.period) ||
        !Number.isSafeInteger(reservation.maxCostMicros) || reservation.maxCostMicros < 0) throw Error('invalid-unsent-reservation');
    const proof = { ...reservation, evidence: `not-dispatched:${nonce}` };
    return this.transaction(() => {
      const old = this.request(id, fingerprint);
      if (old) {
        const owner = this.db.prepare('SELECT nonce,unsent FROM mira_request_presend WHERE request=?').get(id);
        const scope = this.requestBinding(id);
        if (!owner || owner.nonce !== nonce || scope.workId !== binding.workId || scope.revision !== binding.revision ||
            old.response !== null || this.providerResponse(id) !== undefined || this.requestDecision(id)) throw Error('request-presend-conflict');
      } else {
        this.db.prepare('INSERT INTO mira_requests(id,fingerprint) VALUES (?,?)').run(id, fingerprint);
        this.db.prepare('INSERT INTO mira_request_bindings VALUES (?,?,?)').run(id, binding.workId, binding.revision);
        this.db.prepare('INSERT INTO mira_request_presend(request,nonce) VALUES (?,?)').run(id, nonce);
      }
      this.db.prepare('UPDATE mira_request_presend SET unsent=? WHERE request=?').run(JSON.stringify(proof), id);
      this.db.prepare('INSERT INTO mira_request_decisions VALUES (?,?,?)').run(id, 'not-completed', proof.evidence);
      return proof;
    });
  }

  notDispatched(id: string, fingerprint: string): UnsentReservation | undefined {
    this.request(id, fingerprint);
    const row = this.db.prepare('SELECT unsent FROM mira_request_presend WHERE request=?').get(id);
    return row?.unsent ? JSON.parse(String(row.unsent)) as UnsentReservation : undefined;
  }

  recordResponse(id: string, response: string): void {
    if (this.db.prepare('SELECT 1 FROM mira_request_presend WHERE request=? AND unsent IS NOT NULL').get(id))
      throw new Error('request-not-dispatched');
    const result = this.db.prepare('UPDATE mira_requests SET response=? WHERE id=? AND response IS NULL').run(response, id);
    if (result.changes !== 1) throw new Error('request-response-conflict');
  }

  /** Preserve provider evidence before asynchronous billing lookup; never make it executable by itself. */
  recordProviderResponse(id: string, response: string): void {
    if (typeof response !== 'string' || Buffer.byteLength(response) > 1024 * 1024) throw new Error('invalid-provider-response');
    this.transaction(() => {
      this.requestBinding(id);
      const old = this.db.prepare('SELECT response FROM mira_provider_responses WHERE request=?').get(id);
      if (old && old.response !== response) throw new Error('provider-response-conflict');
      this.db.prepare('INSERT OR IGNORE INTO mira_provider_responses VALUES (?,?)').run(id, response);
    });
  }

  providerResponse(id: string): string | undefined {
    this.requestBinding(id);
    return this.db.prepare('SELECT response FROM mira_provider_responses WHERE request=?').get(id)?.response as string | undefined;
  }

  /** Workspace writes hold the same writer lock as amend/cancel, so a new revision never starts halfway through one. */
  withWriteFence<T>(binding: Binding, write: () => T): T {
    return this.transaction(() => { this.assertCurrent(binding); return write(); });
  }

  /** Stored rows of the retired stage/verify/publish tools, read-only (old conversations and the owner's views). */
  publication(id: string): Publication {
    identifier(id);
    const row = this.db.prepare('SELECT plan,state,evidence FROM mira_publications WHERE id=?').get(id);
    if (!row || typeof row.plan !== 'string' || typeof row.state !== 'string') throw new Error('unknown-publication');
    return { ...JSON.parse(row.plan) as PublicationPlan, state: row.state as PublicationState, evidence: row.evidence as string | null };
  }

  /** Host-only: retire an old unfinished publication row. Never touches workspace files. */
  discardPublication(id: string, evidence: string): Publication {
    identifier(evidence);
    return this.transaction(() => {
      const current = this.publication(id);
      if (current.state === 'applied') throw new Error('already-applied');
      if (current.state === 'discarded') {
        if (current.evidence !== evidence) throw new Error('reconciliation-conflict');
        return current;
      }
      this.db.prepare("UPDATE mira_publications SET state='discarded',evidence=? WHERE id=?").run(evidence, id);
      this.db.prepare('DELETE FROM mira_file_owners WHERE publication=?').run(id);
      return this.publication(id);
    });
  }

  requestBinding(id: string): Binding {
    const row = this.db.prepare('SELECT workId,revision FROM mira_request_bindings WHERE request=?').get(id);
    if (!row || typeof row.workId !== 'string' || typeof row.revision !== 'number') throw new Error('request-scope-unavailable');
    return { workId: row.workId, revision: row.revision };
  }

  unresolvedRequests(workId: string): string[] {
    return this.db.prepare(`SELECT r.id FROM mira_requests r
      JOIN mira_request_bindings b ON b.request=r.id
      LEFT JOIN mira_request_decisions d ON d.request=r.id
      WHERE b.workId=? AND r.response IS NULL AND d.request IS NULL ORDER BY r.rowid`)
      .all(workId).map(row => String(row.id));
  }

  requestDecision(id: string): { outcome: 'completed' | 'not-completed'; evidence: string } | undefined {
    this.requestBinding(id);
    return this.db.prepare('SELECT outcome,evidence FROM mira_request_decisions WHERE request=?').get(id) as
      { outcome: 'completed' | 'not-completed'; evidence: string } | undefined;
  }

  pendingPublications(): Publication[] {
    return this.db.prepare("SELECT id FROM mira_publications WHERE state NOT IN ('applied','discarded') ORDER BY rowid")
      .all().map(row => this.publication(String(row.id)));
  }

  /** Scoped effect inventory, including applied writes. Never include staged file contents. */
  publicationHistory(workId: string): {id:string;revision:number;state:PublicationState}[] {
    identifier(workId);
    return this.db.prepare('SELECT id,revision,state FROM mira_publications WHERE workId=? ORDER BY rowid')
      .all(workId) as {id:string;revision:number;state:PublicationState}[];
  }

  recordRequestDecision(id: string, decision: { outcome: 'completed' | 'not-completed'; evidence: string }): void {
    identifier(id); identifier(decision.evidence);
    if (!['completed', 'not-completed'].includes(decision.outcome)) throw new Error('invalid-outcome');
    this.transaction(() => {
      this.requestBinding(id);
      const old = this.db.prepare('SELECT outcome,evidence FROM mira_request_decisions WHERE request=?').get(id);
      if (old && (old.outcome !== decision.outcome || old.evidence !== decision.evidence)) throw new Error('reconciliation-conflict');
      this.db.prepare('INSERT OR IGNORE INTO mira_request_decisions VALUES (?,?,?)').run(id, decision.outcome, decision.evidence);
    });
  }
}
