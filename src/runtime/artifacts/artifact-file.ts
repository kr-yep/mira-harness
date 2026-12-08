import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {resolve,relative,dirname,join,isAbsolute} from 'node:path';

const key=(path:string)=>process.platform==='win32'?path.toLowerCase():path;
function notFound(error:unknown):boolean{return error instanceof Error&&'code' in error&&error.code==='ENOENT';}

/** Existing directories only. No links, device names, alternate streams, hidden control files, or directory creation. */
export function artifactPath(root:string,name:string):string{
  if(typeof name!=='string'||!name||name.length>240||isAbsolute(name)||/[\\:\x00-\x1f]/.test(name))throw new Error('artifact-path-denied');
  const parts=name.split('/');
  if(parts.some(part=>!part||part.startsWith('.')||/[. ]$/.test(part)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))throw new Error('artifact-path-denied');
  // A Windows 8.3 short name (CREDEN~1) reaches a folder or file that the rules refuse by its long name.
  if(process.platform==='win32'&&parts.some(part=>/~\d/.test(part)))throw new Error('artifact-path-denied');
  const base=resolve(root);
  if(fs.lstatSync(base).isSymbolicLink()||!fs.lstatSync(base).isDirectory()||key(fs.realpathSync(base))!==key(base))throw new Error('artifact-root-denied');
  const target=resolve(base,...parts);
  if(relative(base,target).startsWith('..')||key(target)===key(base))throw new Error('artifact-path-denied');
  let cursor=base;
  for(const [index,part] of parts.entries()){
    cursor=join(cursor,part);
    try{
      const stat=fs.lstatSync(cursor);
      // The root was realpath-checked above, and lstat rejects a link or junction at each level
      // below it, so a realpath per level (a walk from the drive root each time) repeated work.
      if(stat.isSymbolicLink())throw new Error('artifact-link-denied');
      if(index<parts.length-1?!stat.isDirectory():!stat.isFile()||stat.nlink!==1)throw new Error('artifact-file-denied');
    }catch(error){if(index===parts.length-1&&notFound(error))return target;throw error;}
  }
  return target;
}

function same(a:fs.BigIntStats,b:fs.BigIntStats){return a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs&&
  a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.size===b.size&&b.nlink===1n&&b.isFile();}
/** Return the exact bounded buffer whose original FD/named identity was checked.
 * Missing paths return null; links and changes are errors, never absence. */
export function readArtifactFile(root:string,path:string,maxBytes:number):Buffer|null{
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1)throw Error('artifact-read-finite-cap');
  const target=artifactPath(root,path);let before:fs.BigIntStats;
  try{before=fs.lstatSync(target,{bigint:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
  if(before.size>BigInt(maxBytes))throw Error('artifact-too-large');
  if(before.nlink!==1n||!before.isFile()||before.isSymbolicLink())throw Error('artifact-read-size-or-kind');
  const fd=fs.openSync(target,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  try{const opened=fs.fstatSync(fd,{bigint:true});if(!same(before,opened))throw Error('artifact-read-open-conflict');
    const bytes=Buffer.alloc(Number(opened.size));let offset=0;
    while(offset<bytes.length){const n=fs.readSync(fd,bytes,offset,bytes.length-offset,null);if(!n)break;offset+=n;}
    if(offset!==bytes.length||fs.readSync(fd,Buffer.alloc(1),0,1,null)!==0||!same(opened,fs.fstatSync(fd,{bigint:true}))||
      !same(opened,fs.lstatSync(artifactPath(root,path),{bigint:true})))throw Error('artifact-read-conflict');return bytes;
  }finally{fs.closeSync(fd);}
}
export const artifactBytesHash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

/** Create missing parent folders of a workspace path, refusing links and non-folders on the way. */
export function ensureParentDirectories(root:string,name:string):void{
  const parts=name.split('/').slice(0,-1);let cursor=resolve(root);
  for(const part of parts){
    cursor=join(cursor,part);
    try{const stat=fs.lstatSync(cursor);if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('artifact-path-denied');}
    catch(error){if(!notFound(error))throw error;fs.mkdirSync(cursor);}
  }
}

/** Write one workspace file. A replacement goes through a temporary file and a rename; a creation never replaces a
 * file another process created meanwhile. `expected` is the content hash the caller checked (null: the file must not
 * exist); it is compared again just before the rename. Nothing here deletes a user file. */
export function writeArtifactFile(root:string,path:string,bytes:Buffer,expected:string|null):void{
  const target=artifactPath(root,path);
  const temporary=join(dirname(target),`.mira-write-${randomUUID()}.tmp`);
  try{
    fs.writeFileSync(temporary,bytes,{flag:'wx',flush:true});
    if(expected!==null)fs.chmodSync(temporary,fs.lstatSync(target).mode);
    const current=readArtifactFile(root,path,8*1024*1024);
    if((current===null?null:artifactBytesHash(current))!==expected)throw Error('workspace-file-changed-before-write');
    if(expected===null)fs.linkSync(temporary,target);
    else fs.renameSync(temporary,target);
  }finally{
    try{fs.unlinkSync(temporary);}catch(error){if(!notFound(error))throw error;}
  }
}
