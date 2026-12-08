import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
const run=promisify(execFile),win=process.platform==='win32';
const library=fileURLToPath(new URL('../scripts/windows-host-token.ps1',import.meta.url));
const helper=fileURLToPath(new URL('../scripts/windows-background-host.ps1',import.meta.url));
const observer=fileURLToPath(new URL('./fixtures/host_token_observation.ps1',import.meta.url));
const psQuote=s=>"'"+s.replaceAll("'","''")+"'";
const powershell=script=>run('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,timeout:12000,maxBuffer:8192});

test('host token policy only disables; a default-only privilege is not active',{skip:!win,timeout:20000},async t=>{
  const result=await powershell(`$ErrorActionPreference='Stop'; . ${psQuote(library)}
$initial=[MiraHostToken]::CaptureCurrentToken()
$policy=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String((New-HostTokenPolicy))) | ConvertFrom-Json
# A wider allowlist must never activate any currently disabled privilege.
$policy.enabledPrivileges=@($policy.presentPrivileges)
Apply-HostTokenPolicy ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($policy|ConvertTo-Json -Compress))))
$permissive=[MiraHostToken]::CaptureCurrentToken()
# Disable in this disposable test process only. Default flags remain independently observable.
$policy.enabledPrivileges=@()
Apply-HostTokenPolicy ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($policy|ConvertTo-Json -Compress))))
$disabled=[MiraHostToken]::CaptureCurrentToken()
$observed=(& ${psQuote(observer)} -TargetProcessId $PID) | ConvertFrom-Json
@{initial=$initial;permissive=$permissive;disabled=$disabled;observed=$observed.target} | ConvertTo-Json -Depth 5 -Compress`);
  const view=JSON.parse(result.stdout);
  assert.deepEqual(view.permissive.enabledPrivileges,view.initial.enabledPrivileges,'allowlist is never an enable request');
  assert.deepEqual(view.disabled.enabledPrivileges,[]);assert.deepEqual(view.observed.enabledPrivilegeLuids,[]);
  assert.deepEqual(view.disabled.presentPrivileges,view.initial.presentPrivileges,'disabling never removes assigned privileges');
  assert.deepEqual(view.observed.presentPrivilegeLuids,view.initial.presentPrivileges);
  if(view.observed.defaultPrivilegeLuids.length===0){t.skip('this account has no default-only flag counterexample; no-enable and disabled-state checks passed');return;}
  assert.ok(view.observed.defaultPrivilegeLuids.every(luid=>!view.observed.enabledPrivilegeLuids.includes(luid)),'default-only bits are not active');
});

test('invalid host token policy is pre-create and cannot write a child effect',{skip:!win,timeout:20000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-token-policy-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const captured=JSON.parse((await powershell(`$ErrorActionPreference='Stop'; . ${psQuote(library)}; [MiraHostToken]::CaptureCurrentToken() | ConvertTo-Json -Compress`)).stdout);
  const base={...captured},variants=[['empty',''],['malformed','%%%'],['wrong-user',{...base,userSid:'S-1-5-18'}],
    ['scalar-list',{...base,presentPrivileges:base.presentPrivileges[0]}],['coerced-number',{...base,elevation:String(base.elevation)}],
    ['duplicate-enabled',{...base,enabledPrivileges:[...base.presentPrivileges,...base.presentPrivileges]}]];
  for(const [name,policy]of variants){
    const effect=join(root,name+'.effect'),receipt=join(root,'.host-launch-'+randomUUID()+'.json');
    const payload=Buffer.from(JSON.stringify({executable:process.execPath,args:['-e','require("node:fs").writeFileSync('+JSON.stringify(effect)+',"bad")'],cwd:root,log:join(root,name+'.log')})).toString('base64');
    const encoded=typeof policy==='string'?policy:Buffer.from(JSON.stringify(policy)).toString('base64');
    await assert.rejects(powershell(`& ${psQuote(helper)} -Payload ${psQuote(payload)} -Receipt ${psQuote(receipt)} -TokenPolicy ${psQuote(encoded)}`),error=>error.code===1,name);
    const failure=JSON.parse(readFileSync(receipt,'utf8'));assert.equal(failure.phase,'pre-create',name);assert.equal(failure.reason,'host-launch-preparation-failed',name);
    assert.equal(existsSync(effect),false,name);assert.equal(existsSync(join(root,name+'.log')),false,'token rejection precedes log/child effect');
  }
});
