import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {defaultDevRoot} from '../qualification/lib/external-inputs.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dev=path.resolve(process.env.MIRA_TEST_DEV_ROOT||defaultDevRoot(root));
const python=path.join(dev,'projects/tools/pdf-markdown/.venv/Scripts/python.exe');
test('supervisor exact parent control, native Job evidence and clean open-pipe shutdown',
 {skip:process.platform!=='win32'?'Windows local supervisor only':!fs.existsSync(python)?'Existing isolated Python unavailable; no install':false},()=>{
 const result=spawnSync(python,['-B','-X','utf8',path.join(root,'test/fixtures/document/supervisor_cases.py')],
  {cwd:root,encoding:'utf8',windowsHide:true,timeout:45000,maxBuffer:1024*1024});
 assert.ifError(result.error);assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
 assert.match(result.stderr,/Ran 7 tests/);assert.match(result.stderr,/\bOK\b/);
});
