#!/usr/bin/env node
// Developer qualification of a Mira candidate copy. Never invoked by daily runtime.
// Usage from the candidate directory: node <this file> <existing dependency directory>
import {writeFileSync,readdirSync,lstatSync,symlinkSync,existsSync,realpathSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {spawnSync} from 'node:child_process';

const [dependencyRoot,...extra]=process.argv.slice(2),root=process.cwd();
if(extra.length||!dependencyRoot||!lstatSync(dependencyRoot).isDirectory())throw Error('dependency-directory-required');
const link=join(root,'node_modules');
if(!existsSync(link))symlinkSync(resolve(dependencyRoot),link,process.platform==='win32'?'junction':'dir');
else if(realpathSync(link)!==realpathSync(dependencyRoot))throw Error('unexpected-dependency-directory');
const tests=readdirSync(join(root,'test')).filter(name=>name.endsWith('.test.mjs')).sort().map(name=>'test/'+name);
if(!tests.length)throw Error('no-tests-found');
const jobs=[['tests',['--experimental-strip-types','--test','--test-reporter=spec',...tests]],
 ['memory-types',[join(link,'typescript/lib/tsc.js'),'-p','tsconfig.memory.json']],
 ['runtime-types',[join(link,'typescript/lib/tsc.js'),'-p','tsconfig.runtime.json']]];
for(const [id,args] of jobs){
 // Full regression takes longer than the legacy 100-second candidate deadline.
 // This explicit developer command runs to completion; the invoking host owns cancellation.
 const result=spawnSync(process.execPath,args,{cwd:root,env:process.env,encoding:'utf8',windowsHide:true,maxBuffer:4*1024*1024});
 const output=(result.stdout??'')+(result.stderr??''),log=join(root,`mira-check-${id}.log`);writeFileSync(log,output);
 if(result.error||result.status!==0){console.error(`${id} failed; full log: ${log}\n${output.slice(-180000)}`);process.exit(1);}
 console.log(`${id}: passed\n${output.split('\n').filter(line=>/tests |pass |fail |duration_ms/.test(line)).slice(-8).join('\n')}`);
}
