import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {assertOutsideRepository,qualificationIdentity} from '../qualification/lib/qualification-inputs.mjs';
import {productionBoundary} from '../qualification/lib/production-boundary.mjs';
import {installedInputs} from '../qualification/lib/external-inputs.mjs';

function fixture(t){const root=mkdtempSync(join(tmpdir(),'mira-qualification-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return root;}
test('qualification output rejects inside-root dot-dot-prefixed names and allows a sibling',t=>{
  const parent=fixture(t),root=join(parent,'repo');mkdirSync(root);
  for(const out of [root,join(root,'result'),join(root,'..named','result')])
    assert.throws(()=>assertOutsideRepository(root,out),/outside-repository/);
  assert.equal(assertOutsideRepository(root,join(parent,'results')),join(parent,'results'));
});
test('qualification identity changes with helper, script, config and execution environment',t=>{
  const root=fixture(t);for(const dir of ['src','scripts','config','test/helpers'])mkdirSync(join(root,dir),{recursive:true});
  for(const file of ['src/main.mjs','scripts/host.mjs','config/route.json','test/helpers/host.mjs'])writeFileSync(join(root,file),'first');
  let previous=qualificationIdentity(root,{testRoot:'a'}).inputsSha256;
  for(const file of ['test/helpers/host.mjs','scripts/host.mjs','config/route.json']){
    writeFileSync(join(root,file),'changed');const next=qualificationIdentity(root,{testRoot:'a'}).inputsSha256;
    assert.notEqual(next,previous);previous=next;
  }
  assert.notEqual(qualificationIdentity(root,{testRoot:'b'}).inputsSha256,previous);
});
test('production dependency scan checks reexports, side-effect imports, literal dynamic imports and script bridges',t=>{
  const root=fixture(t);for(const dir of ['src','scripts','qualification'])mkdirSync(join(root,dir));
  writeFileSync(join(root,'src/main.mjs'),"import '../scripts/bridge.mjs';\nexport * from '../qualification/check.mjs';\nimport('node:test');\nimport(pluginPath);\n");
  writeFileSync(join(root,'scripts/bridge.mjs'),"import '../qualification/check.mjs';");
  const result=productionBoundary(root);assert.equal(result.violations.length,3);assert.equal(result.dynamic.length,1);
});
test('production sources do not import qualification, test or synthetic example code',()=>{
  assert.deepEqual(productionBoundary(fileURLToPath(new URL('..',import.meta.url))).violations,[]);
});

test('production boundary catches verification subprocesses and self-test flags without treating instructions as execution',t=>{
  const root=fixture(t);mkdirSync(join(root,'scripts'));
  writeFileSync(join(root,'scripts/runtime.mjs'),[
    "import {execFileSync as run} from 'node:child_process';",
    "const args=['qualification/cli/qualify-main.mjs']; run(process.execPath,args);",
    "const jobs=[['--test','test/example.test.mjs']];",
    "console.log('Run node qualification/cli/qualify-main.mjs separately');",
    "run(process.execPath,hostProfile.args);",
  ].join('\n'));
  const result=productionBoundary(root);
  assert.deepEqual(result.violations.map(v=>v.kind).sort(),['self-test-command','verification-subprocess']);
});

test('production boundary resolves absolute and file-URL imports into verification directories',t=>{
  const root=fixture(t);mkdirSync(join(root,'scripts'));mkdirSync(join(root,'qualification'));
  const absolute=join(root,'qualification','check.mjs');
  writeFileSync(join(root,'scripts/runtime.mjs'),`import ${JSON.stringify(absolute)};\nimport(${JSON.stringify(pathToFileURL(absolute).href)});`);
  assert.equal(productionBoundary(root).violations.length,2);
});

test('qualification binds installed dependency bytes, additions, removals and external scope',t=>{
  const root=fixture(t),external=fixture(t),file=join(external,'dependency.js');writeFileSync(file,'old');
  const roots=[{label:'sdk',path:external}],before=qualificationIdentity(root,{},roots);
  writeFileSync(file,'new');assert.notEqual(qualificationIdentity(root,{},roots).inputsSha256,before.inputsSha256);
  const changed=qualificationIdentity(root,{},roots);writeFileSync(join(external,'native.dll'),'installed');
  assert.notEqual(qualificationIdentity(root,{},roots).inputsSha256,changed.inputsSha256);
  assert.equal(installedInputs(roots).length,2);
  assert.notEqual(qualificationIdentity(root,{},[]).inputsSha256,changed.inputsSha256);
  rmSync(file);assert.notEqual(qualificationIdentity(root,{},roots).inputsSha256,changed.inputsSha256);
  assert.throws(()=>installedInputs([{label:'missing',path:file}]),/ENOENT/);
});
