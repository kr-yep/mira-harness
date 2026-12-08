// Native CLI metadata only. Never submits a user message, starts a task or changes a grant.
// Claude control handshake: https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/query.py
import {spawn} from 'node:child_process';
export async function nativeModelCatalog(kind,executable,{cwd,spawnProcess=spawn,timeoutMs=30000}={}){
 if(!['claude','codex'].includes(kind))throw Error('unsupported-native-catalog');
 const args=kind==='codex'?['app-server','--stdio']:
  ['-p','--input-format','stream-json','--output-format','stream-json','--verbose','--no-session-persistence',
   '--setting-sources','','--tools','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
   '--settings','{"disableAllHooks":true}','--disable-slash-commands'];
 const child=spawnProcess(executable,args,{cwd,windowsHide:true,stdio:['pipe','pipe','pipe']});
 let buffer='',bytes=0,sequence=0,ended=false;const pending=new Map();
 const fail=()=>{for(const p of pending.values())p.reject(Error('native-catalog-unavailable'));pending.clear();};
 const stop=()=>{fail();child.kill();};const timer=setTimeout(stop,timeoutMs);
 child.on('error',()=>{ended=true;fail();});child.on('exit',()=>{ended=true;fail();});
 child.stdin.on('error',stop);child.stdout.on('error',stop);child.stderr.on('error',stop);
 child.stderr.on('data',b=>{bytes+=b.length;if(bytes>4*1024*1024)stop();});
 child.stdout.setEncoding('utf8');child.stdout.on('data',b=>{
  bytes+=Buffer.byteLength(b);if(bytes>4*1024*1024)return stop();buffer+=b;let i;
  while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);if(!line.trim())continue;
   let message;try{message=JSON.parse(line);}catch{return stop();}
   if(['assistant','stream_event'].includes(message.type))return stop();
   const id=kind==='claude'?message.response?.request_id:message.id,p=pending.get(id);if(!p)continue;pending.delete(id);
   if(message.error||message.response?.subtype==='error')p.reject(Error('native-catalog-refused'));
   else p.resolve(kind==='claude'?message.response?.response:message.result);
  }
 });
 const request=(method,params)=>new Promise((resolve,reject)=>{
  if(ended){reject(Error('native-catalog-exited'));return;}
  const id=kind==='claude'?'catalog-'+(++sequence):++sequence;pending.set(id,{resolve,reject});
  child.stdin.write(JSON.stringify(kind==='claude'?{type:'control_request',request_id:id,request:{subtype:method,...params}}:{id,method,params})+'\n');
 });
 try{
  let models;
  if(kind==='claude'){const result=await request('initialize',{hooks:{},skills:[]});models=result?.models;}
  else{await request('initialize',{clientInfo:{name:'mira_catalog',title:'Mira model catalog',version:'1.0.0'}});
   child.stdin.write('{"method":"initialized"}\n');models=[];let cursor;const seen=new Set();
   do{const page=await request('model/list',{includeHidden:false,limit:100,...(cursor?{cursor}:{})});
    if(!Array.isArray(page?.data))throw Error('native-catalog-schema');models.push(...page.data);cursor=page.nextCursor;
    if(models.length>500||cursor&&(typeof cursor!=='string'||seen.has(cursor)))throw Error('native-catalog-pagination');if(cursor)seen.add(cursor);
   }while(cursor);
  }
  if(!Array.isArray(models)||models.length>500)throw Error('native-catalog-schema');
  const fields=['id','model','value','displayName','description','supportedReasoningEfforts','defaultReasoningEffort','supportsEffort','supportedEffortLevels'];
  return {state:'observed',source:kind==='claude'?'native-claude-initialize':'native-codex-model/list',
   models:models.map(m=>Object.fromEntries(fields.filter(k=>Object.hasOwn(m,k)).map(k=>[k,m[k]]))),userPromptsSent:0};
 }finally{clearTimeout(timer);child.stdin.end();if(!ended)await new Promise(resolve=>{const timer=setTimeout(()=>{child.kill();resolve();},2000);child.once('exit',()=>{clearTimeout(timer);resolve();});});}
}

export function parseAgyModels(stdout){
 const seen=new Set(),models=[];
 for(const line of stdout.split(/\r?\n/)){
  const match=/^([a-z][a-z0-9.-]{0,100})\t(.{1,300})$/.exec(line.trim());if(!match)continue;
  const [,id,label]=match;if(seen.has(id))throw Error('duplicate-agy-model');seen.add(id);
  models.push({id,label,effort:/(?:^|-)(low|medium|high|xhigh|max)$/.exec(id)?.[1]??null,
   provider:id.startsWith('gemini-')?'google':id.startsWith('claude-')?'anthropic':'other'});
 }
 if(!models.length)throw Error('agy-model-catalog-empty');return models;
}
