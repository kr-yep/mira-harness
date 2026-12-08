import {lstatSync,readFileSync,realpathSync,existsSync} from 'node:fs';
import {resolve,dirname,join,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {digest} from './main-journal.ts';
import {buildSkillMetadata} from '../../pi/skill-metadata.mjs';

const canonical=p=>process.platform==='win32'?p.toLowerCase():p;
async function installedLoader(piCli){
 let root=dirname(resolve(piCli));
 for(let level=0;level<6;level++,root=dirname(root)){
  const file=join(root,'package.json');if(!existsSync(file))continue;
  const pkg=JSON.parse(readFileSync(file,'utf8'));if(pkg.name!=='@earendil-works/pi-coding-agent')continue;
  const entry=pkg.exports?.['.']?.import;
  if(typeof entry!=='string'||!entry.startsWith('./')||!resolve(root,entry).startsWith(root+sep))throw Error('pi-skill-export-unavailable');
  return (await import(pathToFileURL(resolve(root,entry)).href)).loadSkills;
 }
 throw Error('pi-skill-sdk-not-found');
}
function admittedFile(path,workspaceRoot){
 const stat=lstatSync(path),actual=realpathSync(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>1024*1024||canonical(actual)!==canonical(path))throw Error('unsafe-skill-file');
 if(workspaceRoot){const root=canonical(realpathSync(workspaceRoot)),file=canonical(actual);
  if(file===root||file.startsWith(root+sep))throw Error('skill-file-must-be-outside-workspace');}
 return readFileSync(path,'utf8');
}

/** Host-selected files only. Pi parses metadata locally; only the returned index enters Main context. */
export async function loadSkillSources(entries,{piCli,baseDirectory,workspaceRoot,loadSkills}={}){
 if(entries===undefined)return [];
 if(!Array.isArray(entries)||entries.length>64)throw Error('invalid-host-skills');
 const selected=entries.map(entry=>{
  if(!entry||typeof entry.path!=='string'||!entry.path.endsWith('.md')||
   ('description' in entry&&(typeof entry.description!=='string'||!entry.description.trim()||entry.description.length>240))||
   (entry.references!==undefined&&(!Array.isArray(entry.references)||entry.references.length>8)))throw Error('invalid-host-skill');
  const path=resolve(baseDirectory,entry.path),content=admittedFile(path,workspaceRoot);
  return {path,content,description:entry.description,references:(entry.references??[]).map(ref=>{
   if(!ref||typeof ref.path!=='string'||typeof ref.description!=='string'||!ref.description.trim()||ref.description.length>240)throw Error('invalid-skill-reference');
   const file=resolve(dirname(path),ref.path);return {path:file,description:ref.description,contentHash:digest(admittedFile(file,workspaceRoot))};
  })};
 });
 if(new Set(selected.map(e=>canonical(e.path))).size!==selected.length)throw Error('duplicate-host-skill');
 if(!selected.length)return [];
 const loader=loadSkills??await installedLoader(piCli);
 const result=loader({cwd:baseDirectory,agentDir:baseDirectory,skillPaths:selected.map(e=>e.path),includeDefaults:false});
 if(result.diagnostics.length||result.skills.length!==selected.length)throw Error('skill-metadata-not-qualified');
 const metadata=buildSkillMetadata(result.skills),sources=[];
 for(const skill of result.skills){
  const entry=selected.find(e=>e.path===resolve(skill.filePath));if(!entry)throw Error('skill-outside-host-list');
  if(admittedFile(entry.path,workspaceRoot)!==entry.content)throw Error('skill-changed-during-load');
  const info=metadata.find(m=>m.name===skill.name);if(!info)continue; // Disabled skills have no callable source.
  const id='skill-'+digest(entry.path).slice(0,32);
  sources.push({id,path:entry.path,description:entry.description??(info.description||skill.name),
   skill:{name:skill.name,entryId:id,contentHash:digest(entry.content)}});
  for(const ref of entry.references)sources.push({id:'skillref-'+digest({entry:entry.path,path:ref.path}).slice(0,32),
   path:ref.path,description:ref.description,skill:{name:skill.name,entryId:id,contentHash:ref.contentHash}});
 }
 if(sources.length>80||new Set(sources.map(s=>s.id)).size!==sources.length)throw Error('skill-source-index-too-large-or-duplicate');
 return sources;
}
