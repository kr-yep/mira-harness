// Run by hand (it reads the owner's live state, so it is not in npm test): node --experimental-strip-types --test qualification/cli/daily-state-copy.test.mjs
// Opens a COPY of the owner's real daily state (never the original) under a redirected profile and a fake local model,
// then continues a stored conversation. Skipped when the daily-use folder is not on this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,cpSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

const live=process.env.MIRA_DAILY_USE_DIR??'C:/mira-profile';
const present=existsSync(join(live,'daily-host.json'))&&existsSync(join(live,'daily-state','service.sqlite'));
const repo=resolve(import.meta.dirname,'../..');

/** Stored worker grants name absolute folders; point them at the copy. */
function moveStoredPaths(stateDir,fromBase,toBase){
  const slash=p=>p.replace(/\\/g,'/'),back=p=>p.replace(/\//g,'\\'),escaped=p=>JSON.stringify(back(p)).slice(1,-1);
  const pairs=[[slash(fromBase),slash(toBase)],[escaped(fromBase),escaped(toBase)],[back(fromBase),back(toBase)]];
  for(const name of readdirSync(stateDir).filter(n=>/\.sqlite$/.test(n))){
    const db=new DatabaseSync(join(stateDir,name));
    try{
      if(!db.prepare("select 1 from sqlite_master where type='table' and name='agy_grants'").get())continue;
      for(const row of db.prepare('select id,policy from agy_grants').all()){
        let policy=String(row.policy);for(const [a,b] of pairs)policy=policy.split(a).join(b);
        if(policy!==row.policy)db.prepare('update agy_grants set policy=? where id=?').run(policy,row.id);
      }
    }finally{db.close();}
  }
}

test('a copy of the real daily state opens and continues a stored conversation with earlier replies in context',{skip:!present&&'daily-use folder not found'},async t=>{
 const temp=mkdtempSync(join(tmpdir(),'mira-daily-copy-'));
 const requests=[];
 const server=createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');
  const send=(value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
  if(req.url==='/apply-template')return send({prompt:JSON.stringify({messages:body.messages,tools:body.tools})});
  if(req.url==='/tokenize')return send({count:500,max_model_len:90112,tokens:Array(500).fill(1)});
  if(req.url==='/v1/chat/completions'){requests.push(body);
   return send({model:body.model,usage:{prompt_tokens:500,completion_tokens:5,total_tokens:505},choices:[{finish_reason:'stop',message:{role:'assistant',content:'FAKE-REPLY'}}]});}
  send({error:'unexpected '+req.url},404);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 let session;
 t.after(async()=>{try{await session?.service.close();}catch{}server.closeAllConnections();await new Promise(r=>server.close(r));
  assert.ok(resolve(temp).startsWith(resolve(tmpdir())+sep+'mira-daily-copy-'));rmSync(temp,{recursive:true,force:true});});
 const noShm={filter:src=>!/-shm$/.test(src)};
 for(const d of ['daily-state','workspace','candidates','agents','daily-pdf-state'])
  if(existsSync(join(live,d)))cpSync(join(live,d),join(temp,d),{recursive:true,...noShm});
 moveStoredPaths(join(temp,'daily-state'),live,temp);
 const liveRe=new RegExp('^'+live.replace(/[\\/]/g,'[\\\\/]').replace(/\./g,'\\.'),'i');
 const redirect=v=>typeof v==='string'?v.replace(liveRe,temp.replace(/\\/g,'/')):Array.isArray(v)?v.map(redirect):
  v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,redirect(x)])):v;
 const profile=redirect(JSON.parse(readFileSync(join(live,'daily-host.json'),'utf8')));
 profile.localMain.baseUrl=`http://127.0.0.1:${server.address().port}/v1`;
 const profilePath=join(temp,'daily-host.json');writeFileSync(profilePath,JSON.stringify(profile));

 // A stored conversation that already holds an answered request.
 const copyDb=new DatabaseSync(join(temp,'daily-state','service.sqlite'),{readOnly:true});
 let chosen,earlier;try{
  chosen=copyDb.prepare(`select c.id as id,c.workId as workId from service_conversations c
   where c.id<>'chat-daily' and exists(select 1 from inbox_requests r where r.conversationId=c.id and r.state='answered') order by c.sequence limit 1`).get();
 earlier=chosen&&copyDb.prepare("select message from inbox_requests where conversationId=? and state='answered' order by sequence limit 1").get(chosen.id).message;
 }finally{copyDb.close();}
 assert.ok(chosen,'the stored state has an answered conversation');

 const {openServiceHost}=await import(pathToFileURL(join(repo,'scripts/service.mjs')).href);
 session=await openServiceHost(profilePath);
 const item=await session.service.submit(chosen.id,'copy-probe-1',chosen.workId,'請繼續上一個話題。');
 await session.service.waitForIdle();
 assert.equal(session.service.inbox.get(item.id).state,'answered');
 assert.equal(requests.length,1);
 const sent=JSON.stringify(requests[0].messages);
 assert.ok(sent.includes('請繼續上一個話題。'));
 assert.ok(sent.includes(JSON.stringify(earlier).slice(1,-1)),'the earlier stored question is in the packet');

 // Restart on the same copy: the earlier fake reply is now part of the context too.
 await session.service.close();session=await openServiceHost(profilePath);
 const second=await session.service.submit(chosen.id,'copy-probe-2',chosen.workId,'第二個問題');
 await session.service.waitForIdle();
 assert.equal(session.service.inbox.get(second.id).state,'answered');
 assert.ok(JSON.stringify(requests.at(-1).messages).includes('FAKE-REPLY'));
});
