import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,statSync,linkSync,symlinkSync,unlinkSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';

async function fixture(t,extra={}){
  const root=mkdtempSync(join(tmpdir(),'mira-local-session-'));
  const options={service:{},workId:'work',conversationId:'chat',accessCode:randomBytes(32).toString('base64url'),port:0,
    localSessionFile:join(root,'sessions.json'),...extra};
  let web=await serveMainWeb(options);
  t.after(async()=>{await web.close();rmSync(root,{recursive:true,force:true});});
  const f={options,get web(){return web;},
    async restart(overrides={}){const port=new URL(web.localOrigin).port;await web.close();Object.assign(options,{port:Number(port)},overrides);web=await serveMainWeb(options);},
    async request(path,{data,auth,headers={},method}={}){return fetch(web.localOrigin+path,{method:method??(data===undefined?'GET':'POST'),
      headers:{Connection:'close',...(data===undefined?{}:{Origin:web.origin,'Content-Type':'application/json'}),...(auth?{Cookie:auth.cookie,'X-Mira-CSRF':auth.csrf}:{}),...headers},
      body:data===undefined?undefined:JSON.stringify(data)});},
    async login(path='/api/login',data={code:options.accessCode}){const res=await f.request(path,{data});assert.equal(res.status,200);
      return {cookie:res.headers.get('set-cookie').split(';')[0],csrf:(await res.json()).csrf,setCookie:res.headers.get('set-cookie')};},
    async ticket(){const res=await f.request('/api/local-launch',{data:{code:options.accessCode}});assert.equal(res.status,200);return (await res.json()).ticket;}};
  return f;
}

test('local sessions survive exact-origin restart and logout stays revoked',async t=>{
  const f=await fixture(t),ticket=await f.ticket(),auth=await f.login('/api/local-login',{ticket});
  assert.match(auth.setCookie,/Max-Age=2592000/);
  const saved=readFileSync(f.options.localSessionFile,'utf8');
  assert.ok(!saved.includes(f.options.accessCode));assert.ok(!saved.includes(auth.cookie.split('=')[1]));assert.ok(!saved.includes(ticket));
  if(process.platform!=='win32')assert.equal(statSync(f.options.localSessionFile).mode&0o777,0o600);
  await f.restart();assert.equal((await f.request('/api/session',{auth})).status,200);
  assert.equal((await f.request('/api/logout',{auth,data:{},headers:{'X-Mira-CSRF':'wrong'}})).status,403);
  assert.equal((await f.request('/api/logout',{auth,data:{}})).status,200);
  await f.restart();assert.equal((await f.request('/api/session',{auth})).status,401);
});

test('session file rejects changed credential, exact origin, malformed rows and expiry',async t=>{
  const f=await fixture(t),auth=await f.login(),original=readFileSync(f.options.localSessionFile,'utf8'),code=f.options.accessCode;
  await f.restart({accessCode:randomBytes(32).toString('base64url')});assert.equal((await f.request('/api/session',{auth})).status,401);
  await f.restart({accessCode:code});assert.equal((await f.request('/api/session',{auth})).status,200);
  const altered=JSON.parse(original);altered.origin='http://127.0.0.1:1';writeFileSync(f.options.localSessionFile,JSON.stringify(altered));
  await f.restart();assert.equal((await f.request('/api/session',{auth})).status,401);
  for(const content of ['{invalid',JSON.stringify({...JSON.parse(original),sessions:[['bad',{csrf:'bad',expires:Date.now()+60000}]]})]){
    writeFileSync(f.options.localSessionFile,content);await f.restart();assert.equal((await f.request('/api/session',{auth})).status,401);
  }
  const expired=JSON.parse(original);expired.sessions[0][1].expires=Date.now()-1;writeFileSync(f.options.localSessionFile,JSON.stringify(expired));
  await f.restart();assert.equal((await f.request('/api/session',{auth})).status,401);
});

test('launch ticket requires credential and exact Origin, expires and is single-use',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('/api/local-launch',{data:{code:'wrong'}})).status,401);
  for(const Origin of ['', 'http://localhost:'+new URL(f.web.origin).port,'https://evil.invalid']){
    assert.equal((await f.request('/api/local-launch',{data:{code:f.options.accessCode},headers:{Origin}})).status,403);
  }
  const ticket=await f.ticket();
  assert.equal((await f.request('/api/local-login',{data:{ticket},headers:{Origin:'https://evil.invalid'}})).status,403);
  const auth=await f.login('/api/local-login',{ticket});
  assert.equal((await f.request('/api/local-login',{data:{ticket}})).status,401);
  assert.equal((await f.request('/api/session',{auth})).status,200);
  const expired=await f.ticket(),now=Date.now;
  try{Date.now=()=>now()+61000;assert.equal((await f.request('/api/local-login',{data:{ticket:expired}})).status,401);}
  finally{Date.now=now;}
  const lost=await f.ticket();await f.restart();assert.equal((await f.request('/api/local-login',{data:{ticket:lost}})).status,401);
});

test('launch exchanges share login rate limit and bounded ticket capacity',async t=>{
  const f=await fixture(t),first=await f.ticket();
  for(let i=0;i<32;i++)await f.ticket();
  assert.equal((await f.request('/api/local-login',{data:{ticket:first}})).status,401);
  for(let i=0;i<10;i++)assert.equal((await f.request(i%2?'/api/login':'/api/local-launch',{data:{code:'wrong'}})).status,401);
  assert.equal((await f.request('/api/local-launch',{data:{code:f.options.accessCode}})).status,429);
  assert.equal((await f.request('/api/login',{data:{code:f.options.accessCode}})).status,429);
});

test('external mode disables launch and never loads or persists local sessions',async t=>{
  const f=await fixture(t),localAuth=await f.login(),saved=readFileSync(f.options.localSessionFile,'utf8');
  await f.restart({externalOrigin:'https://mira.example.invalid'});
  assert.equal((await f.request('/api/session',{auth:localAuth})).status,401);
  for(const path of ['/api/local-launch','/api/local-login'])assert.equal((await f.request(path,{data:{code:f.options.accessCode,ticket:'unused'}})).status,404);
  const remoteAuth=await f.login();assert.match(remoteAuth.setCookie,/__Host-mira_session=.*Max-Age=86400; Secure/);
  assert.equal(readFileSync(f.options.localSessionFile,'utf8'),saved);
  await f.restart();assert.equal((await f.request('/api/session',{auth:remoteAuth})).status,401);
});

test('without persistent option local session remains ephemeral for 24 hours',async t=>{
  const f=await fixture(t,{localSessionFile:undefined}),auth=await f.login();assert.match(auth.setCookie,/Max-Age=86400/);
  await f.restart();assert.equal((await f.request('/api/session',{auth})).status,401);
});

test('unsafe store targets fail closed at startup and are never overwritten by login',{timeout:5000},async t=>{
  const f=await fixture(t,{service:{subscribe:()=>()=>{},inbox:{events:()=>[]}}}),auth=await f.login(),file=f.options.localSessionFile;
  const original=readFileSync(file,'utf8'),alias=join(file+'-other');
  linkSync(file,alias);
  assert.equal((await f.request('/api/login',{data:{code:f.options.accessCode}})).status,500);
  assert.equal(readFileSync(file,'utf8'),original);
  await assert.rejects(serveMainWeb({...f.options,port:0}),/unsafe-local-session-file/);
  unlinkSync(alias);
  writeFileSync(file,' '.repeat(65537));
  await assert.rejects(serveMainWeb({...f.options,port:0}),/unsafe-local-session-file/);
  const stream=await f.request('/api/events',{auth}),reader=stream.body.getReader();
  assert.equal((await f.request('/api/logout',{data:{},auth})).status,500);
  assert.equal((await reader.read()).done,true);
  assert.equal((await f.request('/api/session',{auth})).status,401);
  assert.equal(readFileSync(file,'utf8').length,65537);
  unlinkSync(file);mkdirSync(file);
  await assert.rejects(serveMainWeb({...f.options,port:0}),/unsafe-local-session-file/);
});

test('symlink store is rejected before read or overwrite',async t=>{
  const f=await fixture(t);await f.login();const file=f.options.localSessionFile,target=file+'-target';
  writeFileSync(target,readFileSync(file));unlinkSync(file);
  try{symlinkSync(target,file,'file');}catch(error){if(error.code==='EPERM'){t.skip('Windows account lacks file symlink privilege');return;}throw error;}
  await assert.rejects(serveMainWeb({...f.options,port:0}),/unsafe-local-session-file/);
  assert.equal((await f.request('/api/login',{data:{code:f.options.accessCode}})).status,500);
});

test('directory aliases are rejected before read or overwrite',async t=>{
  const f=await fixture(t),root=join(f.options.localSessionFile,'..'),alias=root+'-alias';
  symlinkSync(root,alias,process.platform==='win32'?'junction':'dir');
  try{await assert.rejects(serveMainWeb({...f.options,port:0,localSessionFile:join(alias,'sessions.json')}),/unsafe-local-session-file/);}
  finally{unlinkSync(alias);}
});
