import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createModels} from '@earendil-works/pi-ai';
import {openaiCodexProvider} from '@earendil-works/pi-ai/providers/openai-codex';
import {piMainConnection} from '../src/runtime/providers/pi-main-auth.ts';

test('Pi OAuth handoff configures the actual pi-ai provider without inference or credential writes',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-pi-auth-'));
 const claims={exp:Math.floor(Date.now()/1000)+3600,'https://api.openai.com/auth':{chatgpt_account_id:'test-account'}};
 const token='fake.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.fake';
 const cli=join(dir,'cli.mjs');writeFileSync(cli,'console.log('+JSON.stringify(JSON.stringify({status:'ready',provider:'openai-codex',authType:'oauth',credentials:token}))+');');
 const original=globalThis.fetch;let requests=0;
 globalThis.fetch=async(url,options)=>{requests++;assert.equal(url,'https://chatgpt.com/backend-api/wham/usage');assert.equal(options.method,'GET');
  return new Response(JSON.stringify({plan_type:'pro',account_id:'test-account',rate_limit:{allowed:true,limit_reached:false},credits:{has_credits:false,unlimited:false,balance:'0'}}),{headers:{'content-type':'application/json'}});};
 t.after(()=>{globalThis.fetch=original;assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-pi-auth-'));rmSync(dir,{recursive:true,force:true});});
 const plain=createModels();plain.setProvider(openaiCodexProvider());
 assert.equal(await plain.getAuth('openai-codex',{apiKey:token}),undefined,'explicit token alone does not configure OAuth-only provider');
 const connected=piMainConnection(cli);await connected.authorize();
 const auth=await connected.models.getAuth('openai-codex');assert.equal(auth.source,'OAuth');assert.equal(auth.auth.apiKey,token);assert.equal(requests,1);
});
