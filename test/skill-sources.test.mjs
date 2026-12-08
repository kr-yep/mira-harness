import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,symlinkSync,linkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,resolve,sep} from 'node:path';
import {loadSkillSources} from '../src/runtime/main/skill-sources.mjs';
import {digest} from '../src/runtime/main/main-journal.ts';
import {mainWorkProfile} from '../src/runtime/host/host-profile.ts';
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-skills-')),path=join(root,'SKILL.md');
 writeFileSync(path,'---\nname: sample\ndescription: short purpose\n---\nPRIVATE BODY');
 mkdirSync(join(root,'project'));writeFileSync(join(root,'ref.md'),'REFERENCE BODY');
 t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-skills-'));rmSync(root,{recursive:true,force:true});});
 const calls=[],options={baseDirectory:root,workspaceRoot:join(root,'project'),loadSkills:args=>{
  calls.push(args);return {diagnostics:[],skills:args.skillPaths.map(filePath=>({name:'sample',description:'short purpose',
   filePath,baseDir:dirname(filePath),disableModelInvocation:false}))};
 }};
 return {root,path,calls,options};
}
test('host admits only explicit files and references; Pi defaults stay disabled and index has no bodies',async t=>{
 const f=fixture(t),sources=await loadSkillSources([{path:'SKILL.md',references:[{path:'ref.md',description:'example'}]}],f.options);
 assert.deepEqual(f.calls[0].skillPaths,[f.path]);assert.equal(f.calls[0].includeDefaults,false);
 assert.equal(sources.length,2);assert.equal(sources[1].skill.entryId,sources[0].id);assert.equal(sources[0].skill.name,'sample');
 assert.equal(sources[1].skill.contentHash,digest('REFERENCE BODY'));assert.ok(!JSON.stringify(sources).includes('PRIVATE BODY'));
});
test('disabled skills and their references have no readable source IDs',async t=>{
 const f=fixture(t),original=f.options.loadSkills;
 f.options.loadSkills=args=>{const r=original(args);r.skills[0].disableModelInvocation=true;return r;};
 assert.deepEqual(await loadSkillSources([{path:'SKILL.md',references:[{path:'ref.md',description:'example'}]}],f.options),[]);
});
test('directory discovery, writable files, duplicate paths and linked files are rejected before Pi parsing',async t=>{
 const f=fixture(t);writeFileSync(join(f.root,'project','SKILL.md'),'bad');
 linkSync(f.path,join(f.root,'hard.md'));
 await assert.rejects(loadSkillSources([{path:'hard.md'}],f.options),/unsafe-skill-file/);
 await assert.rejects(loadSkillSources([{path:'project/SKILL.md'}],f.options),/outside-workspace/);
 await assert.rejects(loadSkillSources([{path:'.'}],f.options),/invalid-host-skill/);
 writeFileSync(join(f.root,'other.md'),'other');
 await assert.rejects(loadSkillSources([{path:'other.md'},{path:'other.md'}],f.options),/duplicate-host-skill/);
 assert.equal(f.calls.length,0);
});
test('reference traversal into model-writable scope or an alias does not widen admission',async t=>{
 const f=fixture(t);writeFileSync(join(f.root,'project','ref.md'),'bad');
 symlinkSync(join(f.root,'project'),join(f.root,'alias'),process.platform==='win32'?'junction':'dir');
 for(const path of ['project/ref.md','alias/ref.md'])await assert.rejects(loadSkillSources([{path:'SKILL.md',references:[{path,description:'ref'}]}],f.options));
 assert.equal(f.calls.length,0);
});
test('missing metadata, diagnostics and files changed during parsing cannot enter the index',async t=>{
 const f=fixture(t),original=f.options.loadSkills;
 for(const loadSkills of [()=>({skills:[],diagnostics:[]}),args=>({...original(args),diagnostics:[{type:'warning'}]}),
  args=>{const result=original(args);writeFileSync(f.path,'changed');return result;}]){
  await assert.rejects(loadSkillSources([{path:'SKILL.md'}],{...f.options,loadSkills}));
 }
});
test('explicit pinned description stays identical after YAML description/body update while fresh contentHash changes, default tracks parsed metadata',async t=>{
 const f=fixture(t);
 f.options.loadSkills=args=>({diagnostics:[],skills:args.skillPaths.map(filePath=>({name:'sample',description:/^description: (.+)$/m.exec(readFileSync(filePath,'utf8'))[1],filePath,baseDir:dirname(filePath),disableModelInvocation:false}))});
 const initialContent='---\nname: sample\ndescription: short purpose\n---\nPRIVATE BODY';
 const initialSources=await loadSkillSources([{path:'SKILL.md',description:'pinned purpose'}],f.options);
 assert.equal(initialSources[0].description,'pinned purpose');
 assert.equal(initialSources[0].skill.contentHash,digest(initialContent));
 const updatedContent='---\nname: sample\ndescription: updated cleanup purpose\n---\nREVISED BODY';
 writeFileSync(f.path,updatedContent);
 const pinnedSources=await loadSkillSources([{path:'SKILL.md',description:'pinned purpose'}],f.options);
 assert.equal(pinnedSources[0].description,'pinned purpose');
 assert.equal(pinnedSources[0].skill.contentHash,digest(updatedContent));
 assert.notEqual(pinnedSources[0].skill.contentHash,initialSources[0].skill.contentHash);
 const defaultSources=await loadSkillSources([{path:'SKILL.md'}],f.options);
 assert.equal(defaultSources[0].description,'updated cleanup purpose');
 assert.equal(defaultSources[0].skill.contentHash,digest(updatedContent));
 const profile=sources=>mainWorkProfile({sources,grant:{id:'test'}});
 assert.deepEqual(profile(pinnedSources),profile(initialSources));
 assert.notDeepEqual(profile(defaultSources),profile(initialSources));
 const spaced=await loadSkillSources([{path:'SKILL.md',description:'  original wording  '}],f.options);
 assert.equal(spaced[0].description,'  original wording  ');
});
test('invalid pins are rejected before loader calls',async t=>{
 const f=fixture(t);
 const invalidEntries=[
  {path:'SKILL.md',description:null},
  {path:'SKILL.md',description:undefined},
  {path:'SKILL.md',description:123},
  {path:'SKILL.md',description:['desc']},
  {path:'SKILL.md',description:{}},
  {path:'SKILL.md',description:''},
  {path:'SKILL.md',description:'   \t \n '},
  {path:'SKILL.md',description:'a'.repeat(241)},
 ];
 for(const entry of invalidEntries){
  await assert.rejects(loadSkillSources([entry],f.options),/invalid-host-skill/);
 }
 assert.equal(f.calls.length,0);
 const maxDescription='a'.repeat(240);
 const validSources=await loadSkillSources([{path:'SKILL.md',description:maxDescription}],f.options);
 assert.equal(validSources[0].description,maxDescription);
 assert.equal(f.calls.length,1);
});
test('disabled skill with pin still yields no source',async t=>{
 const f=fixture(t);
 f.options.loadSkills=args=>({
  diagnostics:[],
  skills:args.skillPaths.map(filePath=>({name:'sample',description:'short purpose',filePath,baseDir:dirname(filePath),disableModelInvocation:true}))
 });
 const sources=await loadSkillSources([{path:'SKILL.md',description:'pinned description',references:[{path:'ref.md',description:'ref'}]}],f.options);
 assert.deepEqual(sources,[]);
});
test('pinned description cannot bypass linked file or workspace checks',async t=>{
 const f=fixture(t);
 writeFileSync(join(f.root,'project','SKILL.md'),'inside');
 linkSync(f.path,join(f.root,'hard.md'));
 await assert.rejects(loadSkillSources([{path:'hard.md',description:'pinned'}],f.options),/unsafe-skill-file/);
 await assert.rejects(loadSkillSources([{path:'project/SKILL.md',description:'pinned'}],f.options),/outside-workspace/);
 assert.equal(f.calls.length,0);
});
