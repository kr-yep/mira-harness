// Captures what one real Main request sends to the local model, using the live daily profile read-only.
// Usage: node --experimental-strip-types qualification/cli/capture-main-request.mjs --out <dir outside the repo>
// A loopback recorder stands in for vLLM; no real model, no live state, no host lease.
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const root=resolve(import.meta.dirname,'../..');
const args=process.argv.slice(2);
// --profile <host.json> checks a candidate host file (e.g. before migrating the live one); default is the live profile.
const profilePath=args.includes('--profile')?resolve(args[args.indexOf('--profile')+1]):(process.env.MIRA_DAILY_HOST_CONFIG ?? 'C:/mira-profile/host.json');
const message='你好，今天可以幫我什麼？';
const out=args[args.indexOf('--out')+1];
if(args.indexOf('--out')<0||!out)throw Error('usage: --out <dir>');
if(resolve(out).toLowerCase().startsWith(root.toLowerCase()))throw Error('--out must be outside the repository');
mkdirSync(out,{recursive:true});

const temp=mkdtempSync(join(tmpdir(),'mira-capture-'));
const state=join(temp,'state');mkdirSync(state);
const keyFile=join(temp,'dummy-key.txt');writeFileSync(keyFile,'dummy-key\n');

const requests=[];
const server=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks).toString('utf8')),json=(v,s=200)=>{res.writeHead(s,{'content-type':'application/json'});res.end(JSON.stringify(v));};
  requests.push({url:req.url,body});
  if(req.url==='/tokenize')return json({count:Math.ceil(JSON.stringify(body).length/3),max_model_len:90112});
  if(req.url==='/v1/chat/completions')return json({model:body.model,usage:{prompt_tokens:100,completion_tokens:12,total_tokens:112},choices:[{
    finish_reason:'stop',message:{role:'assistant',content:'你好！'}}]});
  json({error:'unexpected'},404);
});
server.listen(0,'127.0.0.1');await once(server,'listening');

// Overrides: the temp state directory, the recorder URL, a dummy key file; nothing else is changed.
const profile=JSON.parse(readFileSync(profilePath,'utf8'));
const overrides=[];
const set=(obj,key,value,label)=>{overrides.push(`${label}: ${JSON.stringify(obj[key])?.slice(0,80)} -> ${JSON.stringify(value)?.slice(0,80)}`);obj[key]=value;};
set(profile,'directory',state,'directory');
set(profile.localMain,'baseUrl',`http://127.0.0.1:${server.address().port}/v1`,'localMain.baseUrl');
set(profile.localMain.server,'apiKeyFile',keyFile,'localMain.server.apiKeyFile');
if(profile.documentRuntime)set(profile.documentRuntime,'directory',join(temp,'document-state'),'documentRuntime.directory');
const copy=join(temp,'daily-host.json');
const write=()=>writeFileSync(copy,JSON.stringify(profile,null,1));write();

let main,result,failure,refusal;
try{
  const {loadMainHost}=await import(pathToFileURL(join(root,'src/runtime/host/main-host.mjs')));
  const {openMain}=await import(pathToFileURL(join(root,'src/runtime/main/main.ts')));
  let loaded;
  try{loaded=await loadMainHost(copy);}
  catch(error){
    // The live profile pins document-runtime file hashes; a stale pin is refused. Report it, then drop the PDF/document
    // runtime (it does not belong to the default conversation's request) and load again.
    if(!/document-runtime-snapshot-changed/.test(error.message))throw error;
    refusal=error.message;
    for(const key of ['documentRuntime','documentInput'])set(profile,key,undefined,key);
    set(profile,'projects',profile.projects.filter(p=>!p.documents),'projects (documents entries removed)');
    write();loaded=await loadMainHost(copy);
  }
  const {options}=loaded;
  main=await openMain(options);
  result=await main.run('capture-1',message);
}catch(error){failure=error;}
finally{
  await main?.close();server.closeAllConnections();await new Promise(r=>server.close(r));
}
writeFileSync(join(out,'requests.json'),JSON.stringify(requests,null,1));
if(failure){console.error('capture failed:',failure.stack??failure);console.error('overrides:',overrides);console.error('recorded urls:',requests.map(r=>r.url));process.exitCode=1;}
else{
  const first=requests.find(r=>r.url==='/v1/chat/completions')?.body;
  if(!first)throw Error('no chat completion request recorded');
  writeFileSync(join(out,'request.json'),JSON.stringify(first,null,1));
  const text=m=>typeof m.content==='string'?m.content:JSON.stringify(m.content??'');
  const tools=(first.tools??[]).map(t=>({name:t.function.name,chars:JSON.stringify(t).length})).sort((a,b)=>b.chars-a.chars);
  console.log(JSON.stringify({turn:result?.state,loadRefusal:refusal,overrides,recordedUrls:requests.map(r=>r.url),
    systemMessages:first.messages.filter(m=>m.role==='system'||m.role==='developer').length,
    systemChars:first.messages.filter(m=>m.role==='system'||m.role==='developer').reduce((n,m)=>n+text(m).length,0),
    otherMessageChars:first.messages.filter(m=>m.role!=='system'&&m.role!=='developer').reduce((n,m)=>n+text(m).length,0),
    toolCount:tools.length,toolChars:tools.reduce((n,t)=>n+t.chars,0),tools,
    totalRequestChars:JSON.stringify(first).length,requestJson:join(out,'request.json')},null,1));
}
rmSync(temp,{recursive:true,force:true});
