// Runs a few owner-style prompts through real Main (the local model at the live profile's endpoint) in one
// conversation, with a temporary copy of the live daily profile; the live data folder is only read.
// Usage: node --experimental-strip-types qualification/cli/real-main-run.mjs --out <dir outside the repo>
//          [--root <repo checkout to run, default this one>] [--prompts <json file: array of strings>]
//          [--with-state: start from a copy of the live state folder instead of an empty one]
//          [--keep: keep the temporary state folder for diagnosis and print its path] [--profile <host.json>]
// Writes <out>/turns.json (per turn: state, seconds, model calls, request chars, reply) and prints a summary.
// The local model must already be running; this script starts no service. Prompts that ask for an agent really
// send to that cloud route on the owner's subscription (through the same quota reserve as daily use).
import {createServer,request as httpRequest} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,cpSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,relative} from 'node:path';
import {pathToFileURL} from 'node:url';

const args=process.argv.slice(2),opt=k=>{const i=args.indexOf(k);return i<0?undefined:args[i+1];};
const here=resolve(import.meta.dirname,'../..'),root=resolve(opt('--root')??here),out=opt('--out');
if(!out)throw Error('usage: --out <dir>');
if(resolve(out).toLowerCase().startsWith(here.toLowerCase()))throw Error('--out must be outside the repository');
mkdirSync(out,{recursive:true});
const live=(process.env.MIRA_DAILY_USE_DIR ?? 'C:/mira-profile');
const prompts=opt('--prompts')?JSON.parse(readFileSync(opt('--prompts'),'utf8')):[
  '你好，今天可以幫我什麼？',
  '幫我看一下工作區裡有哪些檔案，挑一個跟我說它在講什麼。',
  '用兩三句話解釋 SQLite 跟一般資料庫伺服器差在哪。',
  '請 Gemini 幫我把這句翻成英文：「今天天氣很好，我想出去走走。」然後把結果告訴我。',
  '記住：我喜歡簡短直接的回答。',
];

// Temp copy: every path under the live folder is redirected; the workspace files are copied, the rest start empty.
const temp=mkdtempSync(join(tmpdir(),'mira-real-run-'));
cpSync(join(live,'workspace'),join(temp,'workspace'),{recursive:true});
// --with-state continues the owner's existing conversation and memory from a copy of the live state folder.
if(args.includes('--with-state'))cpSync(join(live,'daily-state'),join(temp,'daily-state'),{recursive:true});
// --profile <host.json in the live folder>: run that Main (for example an OpenRouter candidate) instead of the daily one.
const profile=JSON.parse(readFileSync(opt('--profile')??join(live,'daily-host.json'),'utf8'));
const liveRe=new RegExp('^'+live.replace(/[\\/]/g,'[\\\\/]').replace(/\./g,'\\.'),'i');
const redirect=v=>typeof v==='string'?v.replace(liveRe,temp.replace(/\\/g,'/')):Array.isArray(v)?v.map(redirect):
  v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,redirect(x)])):v;
const copy=redirect(profile);
// Documents are out of scope here and their pins refuse a changed checkout.
for(const key of ['documentRuntime','documentInput'])delete copy[key];
copy.projects=(copy.projects??[]).filter(p=>!p.documents);
if(root!==here)for(const c of [copy.workspace,...copy.projects.map(p=>p.workspace)])for(const ch of c?.checks??[])
  ch.args=ch.args.map(a=>a.replace(here.replace(/\\/g,'/'),root.replace(/\\/g,'/')));

// Loopback forwarder in front of the real model endpoint, counting what each turn sends (local Main only; a cloud Main is
// counted from its own journal).
const upstream=profile.localMain?new URL(profile.localMain.baseUrl):null;
let turn={calls:0,requestChars:0,firstSystemChars:0,firstToolCount:0,firstToolChars:0};
const server=createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);const body=Buffer.concat(chunks);
  if(req.url.endsWith('/chat/completions')){
    turn.calls++;turn.requestChars+=body.length;
    if(turn.calls===1){try{const b=JSON.parse(body.toString('utf8'));const text=m=>typeof m.content==='string'?m.content:JSON.stringify(m.content??'');
      turn.firstSystemChars=b.messages.filter(m=>m.role==='system'||m.role==='developer').reduce((n,m)=>n+text(m).length,0);
      turn.firstToolCount=(b.tools??[]).length;turn.firstToolChars=JSON.stringify(b.tools??[]).length;}catch{}}
  }
  const path=upstream.pathname.replace(/\/v1\/?$/,'')+req.url;
  const fwd=httpRequest({host:upstream.hostname,port:upstream.port,path,method:req.method,headers:{...req.headers,host:upstream.host}},up=>{
    res.writeHead(up.statusCode,up.headers);up.pipe(res);});
  fwd.on('error',e=>{res.writeHead(502);res.end(String(e.message));});fwd.end(body);
});
if(upstream){server.listen(0,'127.0.0.1');await once(server,'listening');
copy.localMain.baseUrl=`http://127.0.0.1:${server.address().port}${upstream.pathname}`;}
const profilePath=join(temp,'daily-host.json');writeFileSync(profilePath,JSON.stringify(copy,null,1));

const turns=[];let main,failure;
try{
  const {loadMainHost}=await import(pathToFileURL(join(root,'src/runtime/host/main-host.mjs')));
  const {openMain}=await import(pathToFileURL(join(root,'src/runtime/main/main.ts')));
  main=await openMain((await loadMainHost(profilePath)).options);
  for(const [i,message] of prompts.entries()){
    turn={calls:0,requestChars:0,firstSystemChars:0,firstToolCount:0,firstToolChars:0};
    const started=Date.now();let result,error;
    try{result=await main.run('real-'+(i+1),message);}catch(e){error=e instanceof Error?e.message:String(e);}
    turns.push({prompt:message,state:result?.state??'error',seconds:Math.round((Date.now()-started)/100)/10,...turn,
      reply:result?.message??error});
    writeFileSync(join(out,'turns.json'),JSON.stringify({root,turns},null,1));
  }
}catch(e){failure=e;}
finally{await main?.close().catch(()=>{});server.closeAllConnections();await new Promise(r=>server.close(r));}
// Workspace files that differ from the live workspace after the run (the edits Main actually made).
const files=d=>readdirSync(d,{recursive:true,withFileTypes:true}).filter(e=>e.isFile())
  .map(e=>relative(d,join(e.parentPath,e.name)).replace(/\\/g,'/')).filter(p=>!p.startsWith('.'));
const changed=[];
for(const rel of files(join(temp,'workspace'))){
  const now=readFileSync(join(temp,'workspace',rel),'utf8');let before;try{before=readFileSync(join(live,'workspace',rel),'utf8');}catch{}
  if(now!==before)changed.push({path:rel,created:before===undefined,content:now.slice(0,2000)});
}
writeFileSync(join(out,'turns.json'),JSON.stringify({root,turns,changed,failure:failure?.stack},null,1));
for(const c of changed)console.log(`${c.created?'created':'changed'} ${c.path}\n  ${c.content.slice(-300).replace(/\n/g,' / ')}`);
for(const t of turns)console.log(`[${t.state}] ${t.seconds}s calls=${t.calls} req=${t.requestChars} sys=${t.firstSystemChars} tools=${t.firstToolCount}\n  Q: ${t.prompt}\n  A: ${String(t.reply).slice(0,400).replace(/\n/g,' / ')}`);
if(failure){console.error('run failed:',failure.stack??failure);process.exitCode=1;}
if(args.includes('--keep'))console.log('kept temp state:',temp);else rmSync(temp,{recursive:true,force:true});
