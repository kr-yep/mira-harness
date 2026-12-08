import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {DatabaseSync} from 'node:sqlite';
import {diagnoseHost} from '../scripts/doctor.mjs';

function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-doctor-')),configPath=join(root,'host.json'),directory=join(root,'state');
 const grant={id:'test',provider:'openai-codex',model:'gpt-6-sol',maxCalls:2,expiresAt:Date.now()+60000};
 writeFileSync(join(root,'pi.mjs'),'');writeFileSync(join(root,'source.md'),'content');
 writeFileSync(configPath,JSON.stringify({piCli:'pi.mjs'}));
 const options={directory,workId:'test',grant,sources:[{id:'source',path:join(root,'source.md')}],authorize:async()=>({apiKey:'secret-not-output'})};
 t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-doctor-'));rmSync(root,{recursive:true,force:true});});
 return {root,configPath,directory,options,check:extra=>diagnoseHost(configPath,{loader:async()=>({options}),...extra})};
}
test('doctor inspects uninitialized config without creating state, invoking auth or promising readiness',async t=>{
 const f=fixture(t);f.options.authorize=()=>{throw Error('must not authenticate');};
 const r=await f.check();assert.equal(r.state,'configuration-inspected');assert.equal(r.loginChecked,false);
 assert.equal(r.inferenceCalls,0);assert.equal(existsSync(f.directory),false);
 assert.ok(r.checks.some(c=>c.id==='main-ledger'&&c.state==='uninitialized'));
 assert.ok(r.checks.some(c=>c.id==='workspace'&&c.state==='unconfigured'));
});
test('doctor reports expired and changed policies plus missing sources while preserving existing database bytes',async t=>{
 const f=fixture(t);mkdirSync(f.directory);const path=join(f.directory,'main.sqlite');
 const journal=new MainJournal(path,f.options.grant);journal.fixed('host:test',{grantId:'original-grant'});journal.close();
 const before=readFileSync(path);f.options.grant={...f.options.grant,maxCalls:10,expiresAt:0};
 f.options.sources=[{id:'missing',path:join(f.root,'absent.md')}];
 const r=await f.check();assert.equal(r.state,'blocked');
 for(const id of ['sources','main-grant','main-policy'])assert.ok(r.checks.some(c=>c.id===id&&c.state==='blocked'),id);
 assert.deepEqual(readFileSync(path),before);assert.equal(r.ledgerModified,false);
});
test('explicit passive login check reports a bounded result and never exposes credentials or errors',async t=>{
 const f=fixture(t),ok=await f.check({checkLogin:true});assert.equal(ok.loginChecked,true);
 assert.ok(ok.checks.some(c=>c.id==='login'&&c.state==='passed'));assert.ok(!JSON.stringify(ok).includes('secret-not-output'));
 f.options.authorize=async()=>{throw Error('secret-token-in-provider-error');};const denied=await f.check({checkLogin:true});
 assert.equal(denied.state,'blocked');assert.ok(!JSON.stringify(denied).includes('secret-token'));
 assert.equal(existsSync(f.directory),false);
});
test('Anthropic OAuth readiness cannot claim quota recovery or release an existing unknown call',async t=>{
 const f=fixture(t);f.options.grant={...f.options.grant,provider:'anthropic',model:'claude-opus-5-5'};
 mkdirSync(f.directory);const path=join(f.directory,'main.sqlite'),journal=new MainJournal(path,f.options.grant);journal.close();
 let db=new DatabaseSync(path);
 db.prepare('INSERT INTO calls VALUES (?,?,?,?,NULL)').run('old-429',f.options.grant.id,'original-hash','unconfirmed');
 db.close();const before=readFileSync(path);let auth=0;
 f.options.authorize=async()=>{auth++;return {apiKey:'secret-not-output'};};
 const result=await f.check({checkLogin:true});assert.equal(auth,1);assert.equal(result.state,'configuration-inspected');
 assert.match(result.checks.find(c=>c.id==='login').message,/OAuth.*未取得供應商額度/);
 assert.equal(result.checks.find(c=>c.id==='provider-quota').state,'not-observed');
 assert.equal(result.checks.find(c=>c.id==='main-holds').state,'needs-inspection');
 assert.equal(result.inferenceCalls,0);assert.equal(result.ledgerModified,false);
 assert.ok(!JSON.stringify(result).includes('secret-not-output'));assert.deepEqual(readFileSync(path),before);
 db=new DatabaseSync(path,{readOnly:true});try{assert.deepEqual({...db.prepare('SELECT id,state FROM calls').get()},{id:'old-429',state:'unconfirmed'});}finally{db.close();}
});
test('local Main diagnostics need neither Pi nor fake authentication and do not probe server health',async t=>{
 const f=fixture(t);f.options.grant={...f.options.grant,provider:'local-openai',model:'Qwen3.8-27B'};
 writeFileSync(f.configPath,'{}');f.options.authorize=()=>{throw Error('must not authenticate or call a model');};
 for(const checkLogin of [false,true]){
  const result=await f.check({checkLogin});assert.equal(result.state,'configuration-inspected');assert.equal(result.loginChecked,false);
  assert.equal(result.checks.find(c=>c.id==='pi-cli').state,'not-applicable');
  assert.equal(result.checks.find(c=>c.id==='login').state,'not-applicable');
  assert.match(result.checks.find(c=>c.id==='login').message,/服務健康未核對/);
  assert.equal(result.inferenceCalls,0);assert.equal(existsSync(f.directory),false);
 }
});
