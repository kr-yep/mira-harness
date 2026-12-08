import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

export interface DocumentBlobMetadata {id:string;name:string;version:1;hash:string;byteLength:number;policyHash:string;status:'included'|'withdrawn'}
export interface DocumentBlobStoreOptions {directory:string;projectId:string;maxBytes:number;
  /** Optional host capacity check under this store's SAME SQLite writer lock,
   * before creating or claiming a new file, including exact crash orphans. */
  beforePut?:(value:{id:string;byteLength:number;existing:boolean})=>void}
export interface PutBlobParams {id:string;name:string;bytes:Buffer;policyHash:string}
export interface ReadBlobParams {id:string;hash:string;policyHash:string}
export interface WithdrawBlobParams extends ReadBlobParams {evidence:string}
type Identity={dev:bigint;ino:bigint;birthtimeNs:bigint};
const sha256=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const canonical=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
const hash=(value:unknown)=>{if(typeof value!=='string'||!/^[0-9a-f]{64}$/.test(value))throw Error('hash/policyHash must be exact 64-character lowercase hex');};
const id=(value:unknown)=>{if(typeof value!=='string'||!/^[A-Za-z0-9_.-]{1,120}$/.test(value)||['.','..'].includes(value))throw Error('invalid blob id');};
const name=(value:unknown)=>{if(typeof value!=='string'||!value.length||value.length>240||/[\\/\u0000-\u001f\u007f-\u009f]/.test(value)||['.','..'].includes(value))throw Error('invalid blob name');};
const identity=(stat:fs.BigIntStats):Identity=>({dev:stat.dev,ino:stat.ino,birthtimeNs:stat.birthtimeNs});
const same=(a:Identity,b:Identity)=>a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs;
/** insideVerified: the caller has just realpath-checked the store root in this same guard and the
 * path is a direct entry under it (or under blobs, itself just checked). The lstat below still
 * rejects a link at this entry, so the realpath walk from the drive root would repeat work. */
function statAt(file:string,kind:'directory'|'file',optional=false,insideVerified=false):fs.BigIntStats|undefined{
  let stat:fs.BigIntStats;try{stat=fs.lstatSync(file,{bigint:true});}catch(error){if(optional&&(error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  if(stat.isSymbolicLink())throw Error('symbolic link in storage path');
  if(kind==='directory'?!stat.isDirectory():!stat.isFile())throw Error('storage path is not ordinary '+kind);
  if(kind==='file'&&stat.nlink!==1n)throw Error('storage file has hard links or invalid link count');
  if(!insideVerified&&canonical(fs.realpathSync(file))!==canonical(path.resolve(file)))throw Error('noncanonical storage path');
  return stat;
}
function hierarchy(target:string){
  const resolved=path.resolve(target),root=path.parse(resolved).root;let current=root;
  for(const part of resolved.slice(root.length).split(path.sep).filter(Boolean)){
    current=path.join(current,part);let stat:fs.Stats;
    try{stat=fs.lstatSync(current);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')break;throw error;}
    if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('Symlink or non-directory in storage path hierarchy');
    if(canonical(fs.realpathSync(current))!==canonical(current))throw Error('noncanonical storage hierarchy');
  }
}

/** Immutable binary owner in a trusted private directory, not an OS sandbox.
 * SQLite serializes claims; exclusive durable files can remain as orphans after
 * crash. No filesystem/SQLite atomic commit or protection from a hostile actor
 * racing between path checks is claimed. Never reconstruct identity from name. */
export class DocumentBlobStore {
  private readonly directory:string;private readonly blobsDirectory:string;private readonly dbPath:string;
  private readonly projectId:string;private readonly maxBytes:number;
  private readonly beforePut:NonNullable<DocumentBlobStoreOptions['beforePut']>|undefined;
  private readonly rootIdentity:Identity;private readonly blobsIdentity:Identity;
  private dbIdentity:Identity|undefined;private readonly sidecars=new Map<string,Identity>();
  private db:DatabaseSync|undefined;
  constructor(options:DocumentBlobStoreOptions){
    if(!options||typeof options.directory!=='string'||!options.directory.trim())throw Error('Storage directory must be a non-empty string');
    if(typeof options.projectId!=='string'||!/^[A-Za-z0-9_.-]{1,79}$/.test(options.projectId)||['.','..'].includes(options.projectId))throw Error('invalid projectId');
    if(!Number.isSafeInteger(options.maxBytes)||options.maxBytes<=0)throw Error('maxBytes must be a finite positive safe integer');
    if(options.beforePut!==undefined&&typeof options.beforePut!=='function')throw Error('invalid blob capacity callback');
    this.beforePut=options.beforePut;
    this.directory=path.resolve(options.directory);this.projectId=options.projectId;this.maxBytes=options.maxBytes;
    hierarchy(this.directory);fs.mkdirSync(this.directory,{recursive:true,mode:0o700});
    this.rootIdentity=identity(statAt(this.directory,'directory')!);
    this.blobsDirectory=path.join(this.directory,'blobs');hierarchy(this.blobsDirectory);fs.mkdirSync(this.blobsDirectory,{recursive:true,mode:0o700});
    this.blobsIdentity=identity(statAt(this.blobsDirectory,'directory')!);
    this.dbPath=path.join(this.directory,'metadata.sqlite');this.guardPaths();
    const prior=statAt(this.dbPath,'file',true);if(prior)this.dbIdentity=identity(prior);
    try{
      this.db=new DatabaseSync(this.dbPath);this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
      const current=identity(statAt(this.dbPath,'file')!);if(this.dbIdentity&&!same(current,this.dbIdentity))throw Error('metadata DB identity changed');this.dbIdentity=current;
      this.transaction(()=>{
        const tables=this.db!.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
        const initialized=tables.some(table=>table.name==='store_namespace');
        if(tables.length&&!initialized)throw Error('missing owner namespace in existing metadata DB');
        this.db!.exec(`CREATE TABLE IF NOT EXISTS store_namespace(key TEXT PRIMARY KEY,project_id TEXT NOT NULL,created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS blob_metadata(id TEXT PRIMARY KEY,name TEXT NOT NULL,version INTEGER NOT NULL,hash TEXT NOT NULL,
            byte_length INTEGER NOT NULL,policy_hash TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('included','withdrawn')),created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS blob_withdrawals(id TEXT PRIMARY KEY,hash TEXT NOT NULL,policy_hash TEXT NOT NULL,evidence TEXT NOT NULL,
            withdrawn_at TEXT NOT NULL,FOREIGN KEY(id) REFERENCES blob_metadata(id));`);
        const rows=this.db!.prepare('SELECT * FROM store_namespace').all();
        if(!rows.length&&!initialized)this.db!.prepare('INSERT INTO store_namespace VALUES (?,?,?)').run('active_namespace',this.projectId,new Date().toISOString());
        this.assertNamespace();
        const check=this.db!.prepare('PRAGMA quick_check').all();if(check.length!==1||check[0]?.quick_check!=='ok')throw Error('SQLite integrity check failed');
      },false);
      this.guardPaths();
    }catch(error){try{this.db?.close();}finally{this.db=undefined;}throw error;}
  }
  /** Per-operation check. The ancestor walk (hierarchy) runs once, in the constructor, before
   * anything is created. Per operation, one realpath comparison of the root rejects a link anywhere
   * above it (a moved ancestor replaced by a link keeps the root's identity, so the identity pin
   * alone would not); the blobs directory, metadata DB and sidecars are direct entries whose lstat
   * rejects a link, and their identities are pinned. Re-walking every ancestor per entry (quadratic
   * in path depth) was about 95% of document test time on Windows and added no protection. Racing
   * between checks stays out of scope, as the class note says. */
  private guardPaths(){
    if(!same(identity(statAt(this.directory,'directory')!),this.rootIdentity)||!same(identity(statAt(this.blobsDirectory,'directory',false,true)!),this.blobsIdentity))throw Error('storage directory identity changed');
    const stat=statAt(this.dbPath,'file',!this.dbIdentity,true);
    if(this.dbIdentity&&(!stat||!same(identity(stat),this.dbIdentity)))throw Error('metadata DB identity changed');
    for(const suffix of ['-wal','-shm','-journal']){
      const file=this.dbPath+suffix,observed=statAt(file,'file',true,true),pinned=this.sidecars.get(file);
      if(pinned&&(!observed||!same(identity(observed),pinned)))throw Error('metadata sidecar identity changed');
      if(observed&&!pinned)this.sidecars.set(file,identity(observed));
    }
  }
  private assertNamespace(){
    const rows=this.db!.prepare('SELECT key,project_id FROM store_namespace').all();
    if(rows.length!==1||rows[0]?.key!=='active_namespace'||rows[0]?.project_id!==this.projectId)throw Error('Project ID mismatch or corrupt store namespace');
  }
  private open(){if(!this.db)throw Error('DocumentBlobStore has been closed');this.guardPaths();this.assertNamespace();return this.db;}
  private transaction<T>(action:()=>T,guard=true):T{
    // The paths are checked under the writer lock below; checking them before taking it too was a repeat.
    if(!this.db)throw Error('DocumentBlobStore has been closed');const db=this.db;db.exec('BEGIN IMMEDIATE');
    try{this.guardPaths();if(guard)this.assertNamespace();const result=action();this.guardPaths();if(guard)this.assertNamespace();db.exec('COMMIT');return result;}
    catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  private row(blobId:string):DocumentBlobMetadata|undefined{
    const row=this.db!.prepare('SELECT * FROM blob_metadata WHERE id=?').get(blobId);if(!row)return;
    try{id(row.id);name(row.name);hash(row.hash);hash(row.policy_hash);
      if(row.id!==blobId||row.version!==1||!Number.isSafeInteger(row.byte_length)||Number(row.byte_length)<0||!['included','withdrawn'].includes(String(row.status)))throw Error('invalid stored fields');
      const withdrawals=this.db!.prepare('SELECT * FROM blob_withdrawals WHERE id=?').all(blobId);
      if(row.status==='included'&&withdrawals.length||row.status==='withdrawn'&&withdrawals.length!==1)throw Error('withdrawal state conflict');
      for(const w of withdrawals)if(w.id!==row.id||w.hash!==row.hash||w.policy_hash!==row.policy_hash||typeof w.evidence!=='string'||!w.evidence.trim()||w.evidence.length>4096)throw Error('withdrawal evidence conflict');
    }catch{throw Error('Corrupted row in blob_metadata for id '+blobId);}
    return {id:String(row.id),name:String(row.name),version:1,hash:String(row.hash),byteLength:Number(row.byte_length),policyHash:String(row.policy_hash),status:row.status as DocumentBlobMetadata['status']};
  }
  private file(blobId:string){return path.join(this.blobsDirectory,sha256(blobId)+'.bin');}
  private readVerified(file:string,expectedHash:string,length:number):Buffer{
    if(length>this.maxBytes)throw Error('Blob exceeds current store maxBytes policy limit');this.guardPaths();
    const before=statAt(file,'file',false,true)!;
    if(before.size!==BigInt(length))throw Error(`Blob file size ${before.size} does not match expected length ${length}`);
    const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
    try{
      const opened=fs.fstatSync(fd,{bigint:true});if(!opened.isFile()||opened.nlink!==1n||opened.size!==BigInt(length)||!same(identity(opened),identity(before)))throw Error('opened blob fd identity/link/size conflict');
      const bytes=fs.readFileSync(fd);if(bytes.length!==length||sha256(bytes)!==expectedHash)throw Error('Blob file hash or length does not match expected metadata');
      // Return this verified buffer, never reopen the path for a second read.
      return bytes;
    }finally{fs.closeSync(fd);}
  }
  put(params:PutBlobParams):DocumentBlobMetadata{
    this.open();if(!params)throw Error('put parameters required');id(params.id);name(params.name);hash(params.policyHash);
    if(!Buffer.isBuffer(params.bytes))throw Error('bytes must be a Buffer');
    if(params.bytes.length>this.maxBytes)throw Error('Byte length exceeds maxBytes limit');
    const bytes=Buffer.from(params.bytes),digest=sha256(bytes),file=this.file(params.id);
    return this.transaction(()=>{
      const old=this.row(params.id);
      if(this.beforePut?.({id:params.id,byteLength:bytes.length,existing:!!old})!==undefined)throw Error('blob capacity callback must be synchronous void');
      if(old){
        if(old.status==='withdrawn')throw Error('Blob is withdrawn; cannot be overwritten, re-included or re-put');
        if(old.name!==params.name||old.hash!==digest||old.byteLength!==bytes.length||old.policyHash!==params.policyHash)throw Error('Put collision');
        this.readVerified(file,digest,bytes.length);return old;
      }
      this.guardPaths();const orphan=statAt(file,'file',true);
      if(orphan){try{this.readVerified(file,digest,bytes.length);}catch(error){throw Error('Orphan binary found on disk is not an exact intact match. Failing closed without modifying disk: '+String(error));}}
      else{
        const fd=fs.openSync(file,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|(fs.constants.O_NOFOLLOW??0),0o600);
        try{
          const initial=fs.fstatSync(fd,{bigint:true}),named=statAt(file,'file')!;
          if(!initial.isFile()||initial.nlink!==1n||!same(identity(initial),identity(named)))throw Error('new blob fd identity conflict');
          fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);
          const written=fs.fstatSync(fd,{bigint:true});if(written.nlink!==1n||written.size!==BigInt(bytes.length)||!same(identity(written),identity(statAt(file,'file')!)))throw Error('written blob identity conflict');
        }finally{fs.closeSync(fd);}
        this.readVerified(file,digest,bytes.length);
      }
      // An intact crash orphan must be durable too before making metadata readable.
      // Windows FlushFileBuffers requires a writable handle; no truncation or
      // body write occurs on this orphan durability check.
      const syncFd=fs.openSync(file,fs.constants.O_RDWR|(fs.constants.O_NOFOLLOW??0));
      try{const opened=fs.fstatSync(syncFd,{bigint:true});if(opened.nlink!==1n||!same(identity(opened),identity(statAt(file,'file')!)))throw Error('blob changed before metadata claim');fs.fsyncSync(syncFd);}finally{fs.closeSync(syncFd);}
      this.db!.prepare("INSERT INTO blob_metadata VALUES (?,?,1,?,?,?,'included',?)").run(params.id,params.name,digest,bytes.length,params.policyHash,new Date().toISOString());
      return this.row(params.id)!;
    });
  }
  inspect(blobId:string):DocumentBlobMetadata|undefined{this.open();id(blobId);return this.row(blobId);}
  read(params:ReadBlobParams):Buffer{
    this.open();if(!params)throw Error('read parameters required');id(params.id);hash(params.hash);hash(params.policyHash);
    const row=this.row(params.id);if(!row)throw Error('Blob not found');
    if(row.status!=='included')throw Error('Blob reading bytes is forbidden');
    if(row.hash!==params.hash||row.policyHash!==params.policyHash)throw Error('blob hash/policy mismatch');
    return this.readVerified(this.file(row.id),row.hash,row.byteLength);
  }
  withdraw(params:WithdrawBlobParams):DocumentBlobMetadata{
    this.open();if(!params)throw Error('withdraw parameters required');id(params.id);hash(params.hash);hash(params.policyHash);
    if(typeof params.evidence!=='string'||!params.evidence.trim()||params.evidence.length>4096)throw Error('invalid withdrawal evidence');
    return this.transaction(()=>{
      const row=this.row(params.id);if(!row)throw Error('Blob not found');
      if(row.hash!==params.hash||row.policyHash!==params.policyHash)throw Error('withdrawal hash/policy mismatch');
      if(row.status==='withdrawn'){
        const saved=this.db!.prepare('SELECT evidence FROM blob_withdrawals WHERE id=?').get(row.id);
        if(saved?.evidence!==params.evidence)throw Error('conflicting withdrawal rejected');return row;
      }
      this.db!.prepare('INSERT INTO blob_withdrawals VALUES (?,?,?,?,?)').run(row.id,row.hash,row.policyHash,params.evidence,new Date().toISOString());
      this.db!.prepare("UPDATE blob_metadata SET status='withdrawn' WHERE id=?").run(row.id);
      return this.row(row.id)!;
    });
  }
  close():void{if(!this.db)return;try{this.db.close();}finally{this.db=undefined;}}
}
