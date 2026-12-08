import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const python=process.env.MIRA_TEST_PYTHON??'';
const fixture=fileURLToPath(new URL('./fixtures/document/win_job_cases.py',import.meta.url));
const unavailable=process.platform!=='win32'?'Windows Job tests require Windows':!fs.existsSync(python)?'existing pdf-markdown .venv Python unavailable':false;
test('Windows owned Job real process lifecycle and ABI', {skip:unavailable,timeout:120000}, t=>{
  const result=spawnSync(python,['-B',fixture,'test'],{encoding:'utf8',windowsHide:true,timeout:110000,maxBuffer:2*1024*1024,
    env:{...process.env,PYTHONIOENCODING:'utf-8',PYTHONDONTWRITEBYTECODE:'1'}});
  t.diagnostic(result.stdout);
  t.diagnostic(result.stderr);
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stderr,/Ran 12 tests/);
  assert.match(result.stderr,/\nOK\s*$/);
});
