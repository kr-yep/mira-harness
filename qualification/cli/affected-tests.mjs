#!/usr/bin/env node
// Run only the test files whose import closure reaches a changed file.
// Usage: node qualification/cli/affected-tests.mjs [--base <git-ref>] [--list] [files...]
// Without files it uses `git diff --name-only <base>` plus untracked files (base defaults to HEAD).
// A change to package.json, package-lock.json, tsconfig*, config/ or a test helper that no test
// imports by name selects the full suite, since the import graph cannot see those dependencies.
// This is the development loop; the full `npm test` stays the gate before a commit.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';

const root=path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/,'$1')),'../..');
const args=process.argv.slice(2);let base='HEAD',list=false;const named=[];
for(let i=0;i<args.length;i++){if(args[i]==='--base')base=args[++i];else if(args[i]==='--list')list=true;else named.push(args[i]);}
const rel=p=>path.relative(root,path.resolve(root,p)).split(path.sep).join('/');
const git=(...a)=>execFileSync('git',a,{cwd:root,encoding:'utf8'}).split('\n').map(s=>s.trim()).filter(Boolean);
const changed=named.length?named.map(rel):[...new Set([...git('diff','--name-only',base),...git('ls-files','--others','--exclude-standard')])];

const testDir=path.join(root,'test');
const tests=fs.readdirSync(testDir).filter(f=>f.endsWith('.test.mjs')).map(f=>'test/'+f);
const importRe=/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|import\s*['"]([^'"]+)['"]/g;
const deps=new Map();
function imports(file){
  if(deps.has(file))return deps.get(file);const out=new Set();deps.set(file,out);
  let text;try{text=fs.readFileSync(path.join(root,file),'utf8');}catch{return out;}
  for(const m of text.matchAll(importRe)){const spec=m[1]??m[2]??m[3];if(!spec?.startsWith('.'))continue;
    out.add(rel(path.join(path.dirname(file),spec)));}
  return out;
}
function closure(file){const seen=new Set();const stack=[file];
  while(stack.length){const f=stack.pop();if(seen.has(f))continue;seen.add(f);for(const d of imports(f))stack.push(d);}return seen;}

const global=f=>/^(package(-lock)?\.json|tsconfig[^/]*\.json|config\/)/.test(f);
const relevant=changed.filter(f=>/\.(m?[jt]s|json)$/.test(f)&&!f.startsWith('docs/'));
let selected;
if(relevant.some(global))selected=tests;
else{
  const closures=new Map(tests.map(t=>[t,closure(t)]));
  const reached=new Set([...closures.values()].flatMap(c=>[...c]));
  const orphan=relevant.filter(f=>f.startsWith('test/')&&!f.endsWith('.test.mjs')&&!reached.has(f));
  selected=orphan.length?tests:tests.filter(t=>relevant.some(f=>closures.get(t).has(f)));
}
console.error(`affected-tests: ${changed.length} changed, ${selected.length}/${tests.length} test files selected`);
if(list){for(const t of selected)console.log(t);process.exit(0);}
if(!selected.length)process.exit(0);
const run=spawnSync(process.execPath,['--experimental-strip-types','--test',...selected],{cwd:root,stdio:'inherit'});
process.exit(run.status??1);
