// Qualification-only input identity and output placement. Never imported by runtime.
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {release,version} from 'node:os';
import {installedInputs} from './external-inputs.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export function assertOutsideRepository(root,out){
  root=realpathSync(root);out=resolve(out);
  const tail=[];let existing=out;
  while(!existsSync(existing)){tail.unshift(basename(existing));existing=dirname(existing);}
  out=resolve(realpathSync(existing),...tail);
  const rel=relative(root,out);
  if(rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel))throw Error('qualify-out-must-be-outside-repository');
  return out;
}

export function qualificationIdentity(root,environment={},externalRoots=[]){
  const inputs=[];
  const visit=(name)=>{
    const file=join(root,name),stat=lstatSync(file);
    if(stat.isSymbolicLink())throw Error('qualification-input-link: '+name);
    if(stat.isDirectory())for(const entry of readdirSync(file).sort()){
      if(['node_modules','__pycache__','target','.runtime','.git'].includes(entry))continue;
      visit(name?name+'/'+entry:entry);
    }else if(stat.isFile())inputs.push({path:name,sha256:sha(readFileSync(file))});
  };
  // Entire first-party source, fixtures, test helpers and contracts, including additions.
  for(const name of ['src','scripts','config','extensions','web','test','qualification','examples','experiments','integrations','crates','docs','release','.pi','.agents'])
    if(existsSync(join(root,name)))visit(name);
  for(const name of readdirSync(root).sort())if(lstatSync(join(root,name)).isFile()&&!name.startsWith('.'))visit(name);
  inputs.sort((a,b)=>a.path.localeCompare(b.path,'en'));
  const runtime={node:process.version,nodeSha256:sha(readFileSync(process.execPath)),platform:process.platform,
    arch:process.arch,osRelease:release(),osVersion:version(),nodeVersions:process.versions,
    environmentSha256:sha(JSON.stringify(Object.entries(process.env).sort(([a],[b])=>a.localeCompare(b)))),...environment};
  const externalInputs=installedInputs(externalRoots);
  return {inputs,externalInputs,runtime,inputsSha256:sha(JSON.stringify({inputs,externalInputs,runtime}))};
}
