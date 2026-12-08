import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';

// Read-only official app-server RPC. Never starts a thread, inference, login,
// account switch, credit purchase or reset. Raw account data stays in memory.
// Protocol: https://learn.chatgpt.com/docs/app-server#authentication
async function query(executable,signal,spawnProcess){
  signal?.throwIfAborted();
  const child=spawnProcess(executable,['app-server','--stdio'],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  if(!child.stdin||!child.stdout||!child.stderr){child.on('error',()=>{});child.kill();throw Error('codex-cli-pipes-unavailable');}
  const pending=new Map();let buffer='',bytes=0,sequence=0,ended=false;
  const fail=()=>{for(const p of pending.values())p.reject(Error('codex-cli-usage-unavailable'));pending.clear();};
  const stop=()=>{fail();child.kill();};
  const deadline=setTimeout(stop,30000);
  signal?.addEventListener('abort',stop,{once:true});
  child.on('error',()=>{ended=true;fail();});
  child.on('exit',()=>{ended=true;fail();});
  child.stdin.on('error',fail);
  child.stdout.setEncoding('utf8');
  child.stdout.on('error',stop);child.stderr.on('error',stop);
  child.stderr.on('data',chunk=>{bytes+=chunk.length;if(bytes>262144)stop();});
  child.stdout.on('data',chunk=>{
    bytes+=Buffer.byteLength(chunk);if(bytes>262144){stop();return;}
    buffer+=chunk;let offset;
    while((offset=buffer.indexOf('\n'))>=0){
      const line=buffer.slice(0,offset);buffer=buffer.slice(offset+1);
      try{const value=JSON.parse(line);
        if(!value||typeof value!=='object'||value.method!==undefined||
          !Object.hasOwn(value,'result')&&!Object.hasOwn(value,'error'))continue;
        const p=pending.get(value.id);
        if(p){pending.delete(value.id);value.error?p.reject(Error('codex-cli-rpc-failed')):p.resolve(value.result);}
      }catch{stop();return;}
    }
  });
  const request=(method,params)=>new Promise((resolve,reject)=>{
    if(ended||signal?.aborted){reject(Error('codex-cli-usage-unavailable'));return;}
    const id=++sequence;pending.set(id,{resolve,reject});
    child.stdin.write(JSON.stringify({id,method,...(params?{params}:{})})+'\n');
  });
  try{
    await request('initialize',{clientInfo:{name:'mira_quota',title:'Mira quota observation',version:'1.0.0'}});
    child.stdin.write('{"method":"initialized"}\n');
    const account=await request('account/read',{refreshToken:false});
    if(account?.account?.type!=='chatgpt')throw Error('codex-cli-chatgpt-login-required');
    return {account,usage:await request('account/rateLimits/read')};
  }finally{
    clearTimeout(deadline);signal?.removeEventListener('abort',stop);child.stdin.end();
    if(!ended)await new Promise(resolve=>{const timer=setTimeout(()=>{child.kill();resolve();},2000);child.once('exit',()=>{clearTimeout(timer);resolve();});});
  }
}

export async function readCodexCliUsage({executable,expectedAccountId,signal,now=Date.now,spawnProcess=spawn,
  queryUsage=(executable,signal)=>query(executable,signal,spawnProcess)}={}){
  const result={schema:'mira-provider-usage-v1',route:'pi-openai',attemptedAt:new Date(now()).toISOString(),
    state:'unavailable',windows:[],inferenceCalls:0,admission:'observation-only',accountSettingsMutationRequested:false,
    source:'same-account-codex-cli/account/rateLimits/read'};
  try{
    if(!isAbsolute(executable??'')||typeof expectedAccountId!=='string'||!expectedAccountId||signal?.aborted)throw Error();
    const {account,usage}=await queryUsage(executable,signal);
    // Only the personal plan and bucket shape captured on this host are qualified.
    // Workspace IDs alone do not bind individual members of shared plans.
    if(account?.account?.type!=='chatgpt'||account.account.planType!=='prolite'||usage?.accountId!==expectedAccountId)throw Error();
    const map=usage.rateLimitsByLimitId;
    if(map!==undefined&&map!==null&&(typeof map!=='object'||Array.isArray(map)||
      !Object.hasOwn(map,'codex')||Object.keys(map).some(id=>id!=='codex')))throw Error();
    const bucket=map===undefined||map===null?usage.rateLimits:map.codex;
    if(!bucket||typeof bucket!=='object'||Array.isArray(bucket)||bucket.limitId!=='codex')throw Error();
    // Provider denial is stronger than apparently spare percentage windows.
    // The normalized monitor may omit provider-specific flags, so fail here.
    if(usage.ordinaryUsageAllowed===false||bucket.spendControlReached===true)
      return {...result,reason:'codex-cli-subscription-blocked'};
    const windows=['primary','secondary'].flatMap(id=>{
      if(!Object.hasOwn(bucket,id))throw Error('codex-cli-missing-quota-window');
      const value=bucket[id];if(value===null)return [];
      if(typeof value!=='object'||Array.isArray(value))throw Error('codex-cli-invalid-quota-window');
      const used=typeof value.usedPercent==='number'&&Number.isFinite(value.usedPercent)&&value.usedPercent>=0&&value.usedPercent<=100?value.usedPercent:null;
      const reset=Number.isSafeInteger(value.resetsAt)&&value.resetsAt>0?new Date(value.resetsAt*1000):null;
      return [{id,usedPercent:used,remainingPercent:used===null?null:100-used,
        resetsAt:reset&&Number.isFinite(reset.getTime())?reset.toISOString():null,
        durationSeconds:Number.isSafeInteger(value.windowDurationMins)&&value.windowDurationMins>0?value.windowDurationMins*60:null}];
    });
    if(!windows.length)throw Error();
    return {...result,state:'observed',observedAt:new Date(now()).toISOString(),windows,accountMatches:true,
      ordinaryUsageAllowed:typeof usage.ordinaryUsageAllowed==='boolean'?usage.ordinaryUsageAllowed:null};
  }catch{return {...result,reason:'codex-cli-usage-unavailable-or-account-mismatch'};}
}
