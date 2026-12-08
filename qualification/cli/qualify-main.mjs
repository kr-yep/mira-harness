#!/usr/bin/env node
// Qualification for checks kept out of the Main production path (QUALIFY-SEPARATE-20261028).
// Explicit offline run with immutable attempts; production never imports this file.
// Usage: node qualification/cli/qualify-main.mjs --out <directory outside this repository> [--force]
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {assertOutsideRepository,qualificationIdentity} from '../lib/qualification-inputs.mjs';
import {productionBoundary} from '../lib/production-boundary.mjs';
import {qualificationExternalRoots} from '../lib/external-inputs.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const args=process.argv.slice(2),outAt=args.indexOf('--out');
if(outAt<0||!args[outAt+1])throw Error('qualify-out-directory-required');
if(args.some((arg,i)=>i!==outAt&&i!==outAt+1&&arg!=='--force'))throw Error('qualify-invalid-argument');
const out=assertOutsideRepository(root,args[outAt+1]);

const tests=['test/main.test.mjs','test/main-2.test.mjs','test/main-host.test.mjs','test/local-main-host.test.mjs',
  'test/local-main-connection.test.mjs','test/local-thinking-budget.test.mjs','test/main-memory.test.mjs',
  'test/context-projection.test.mjs','test/document-tools.test.mjs','test/local-system-snapshot.test.mjs',
  'test/local-context-budget.test.mjs','test/anthropic-budget-prefix.test.mjs','test/codex-budget-prefix.test.mjs','test/codex-websocket-recovery.test.mjs',
  'test/main-agent-routes.test.mjs','test/agent-workers.test.mjs','test/quota-reserve.test.mjs','test/checked-session.test.mjs','test/child-agent-session.test.mjs',
  'test/qualification-boundary.test.mjs','test/subscription-usage.test.mjs'];
const environment={devRoot:process.env.MIRA_TEST_DEV_ROOT??null,execArgv:process.execArgv};
const external=qualificationExternalRoots(root,environment.devRoot);
const before=qualificationIdentity(root,environment,external.roots),{inputsSha256}=before;
const boundary=productionBoundary(root),leaks=boundary.violations;
mkdirSync(out,{recursive:true});const attempt=mkdtempSync(join(out,'attempt-'));
const run=(command,argv)=>{const started=Date.now(),result=spawnSync(command,argv,{cwd:root,encoding:'utf8',shell:process.platform==='win32'&&command==='npx',maxBuffer:64*1024*1024});
  return {exit:result.status,seconds:(Date.now()-started)/1000,output:(result.stdout??'')+(result.stderr??'')};};
const typecheck=run(process.execPath,[join(root,'node_modules/typescript/bin/tsc'),'-p','tsconfig.runtime.json','--noEmit']);
const suite=run(process.execPath,['--experimental-strip-types','--test',...tests]);
const count=name=>Number(suite.output.match(new RegExp('^# '+name+' (\\d+)$','m'))?.[1]??NaN);
const after=qualificationIdentity(root,environment,external.roots),inputsStable=after.inputsSha256===inputsSha256;
const passed=inputsStable&&!leaks.length&&typecheck.exit===0&&suite.exit===0;
const receipt={schema:3,passed,inputsSha256,inputsStable,inputCount:before.inputs.length,qualifiedAt:new Date().toISOString(),runtime:before.runtime,
  externalInputCount:before.externalInputs.length,externalComplete:external.complete,externalGaps:external.gaps,
  cacheEligible:passed&&external.complete&&count('skipped')===0,
  cacheReason:'Reuse requires this exact first-party/installed-input/runtime identity, complete external scope and no skipped checks; old schema receipts remain historical. This command records an explicit attempt.',
  boundary,typecheck:{exit:typecheck.exit,seconds:typecheck.seconds},
  tests:{files:tests,exit:suite.exit,seconds:suite.seconds,total:count('tests'),pass:count('pass'),fail:count('fail'),skipped:count('skipped')},
  scope:'offline; does not exercise a real model, provider or deployed host'};
writeFileSync(join(attempt,'qualification.log'),'# tsc\n'+typecheck.output+'\n# tests\n'+suite.output,{flag:'wx'});
writeFileSync(join(attempt,'inputs.json'),JSON.stringify(before,null,2)+'\n',{flag:'wx'});
writeFileSync(join(attempt,'qualification.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({state:passed?'passed':'failed',attempt,...receipt,tests:receipt.tests.total+' total, '+receipt.tests.fail+' failed'}));
process.exit(passed?0:1);
