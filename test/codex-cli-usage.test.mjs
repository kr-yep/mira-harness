import test from 'node:test';import assert from 'node:assert/strict';
import {readCodexCliUsage} from '../src/usage/codex-cli-usage.mjs';
import {readPiOpenAIUsage} from '../src/usage/provider-usage.mjs';
import {readFileSync} from 'node:fs';
const now=()=>1800000000000;
const data=()=>JSON.parse(readFileSync(new URL('./fixtures/codex-cli-usage-0.164.0.json',import.meta.url),'utf8'));
const options={executable:'C:/native/codex.exe',expectedAccountId:'private-native-id',now,queryUsage:async()=>data()};
test('Codex native quota requires exact same account and preserves real window with no private identity output',async()=>{
 const r=await readCodexCliUsage(options);assert.equal(r.state,'observed');assert.equal(r.windows[0].remainingPercent,16);
 assert.equal(r.windows[0].durationSeconds,604800);assert.equal(r.accountMatches,true);assert.match(r.source,/codex-cli/);
 assert.ok(!JSON.stringify(r).includes('private-native-id'));
 assert.ok(!JSON.stringify(r).includes('fixture@example.invalid'));assert.equal(r.inferenceCalls,0);
});
test('different, missing or non-ChatGPT identity cannot substitute quota',async()=>{
 for(const change of [d=>d.usage.accountId='different',d=>delete d.usage.accountId,d=>d.account.account.type='apiKey']){
  const d=data();change(d);const r=await readCodexCliUsage({...options,queryUsage:async()=>d});assert.equal(r.state,'unavailable');assert.deepEqual(r.windows,[]);
 }
});
test('unknown percentages and absent windows cannot look like available quota',async()=>{
 const d=data();d.usage.rateLimitsByLimitId.codex.primary.usedPercent=null;
 const r=await readCodexCliUsage({...options,queryUsage:async()=>d});assert.equal(r.windows[0].remainingPercent,null);
 d.usage.rateLimitsByLimitId.codex.primary=null;assert.equal((await readCodexCliUsage({...options,queryUsage:async()=>d})).state,'unavailable');
});
test('malformed native windows cannot disappear beside a known available window',async()=>{
 for(const id of ['primary','secondary'])for(const bad of [false,0,-0,'',true,1,'bad',[],undefined]){
  const d=data();d.usage.rateLimitsByLimitId.codex.primary.usedPercent=0;
  d.usage.rateLimitsByLimitId.codex.secondary={usedPercent:10};d.usage.rateLimitsByLimitId.codex[id]=bad;
  const r=await readCodexCliUsage({...options,queryUsage:async()=>d});
  assert.equal(r.state,'unavailable',JSON.stringify(bad));assert.deepEqual(r.windows,[]);
 }
 for(const id of ['primary','secondary']){
  const d=data();d.usage.rateLimitsByLimitId.codex.secondary={usedPercent:10};d.usage.rateLimitsByLimitId.codex[id]=null;
  const r=await readCodexCliUsage({...options,queryUsage:async()=>d});
  assert.equal(r.state,'observed');assert.equal(r.windows.length,1);
  delete d.usage.rateLimitsByLimitId.codex[id];
  assert.equal((await readCodexCliUsage({...options,queryUsage:async()=>d})).state,'unavailable');
 }
});
test('unqualified plans and ambiguous quota pools fail closed without falling back to a different bucket',async()=>{
 for(const change of [d=>d.account.account.planType='business',d=>delete d.account.account.planType,
  d=>delete d.usage.rateLimitsByLimitId.codex,d=>d.usage.rateLimitsByLimitId.codex=null,
  d=>d.usage.rateLimitsByLimitId.other={primary:{usedPercent:100}},d=>d.usage.rateLimitsByLimitId=[],
  d=>delete d.usage.rateLimitsByLimitId.codex.limitId]){
  const d=data();change(d);assert.equal((await readCodexCliUsage({...options,queryUsage:async()=>d})).state,'unavailable');
 }
});
test('native subscription denial takes precedence over apparently available percentages',async()=>{
 for(const deny of [d=>d.usage.ordinaryUsageAllowed=false,d=>d.usage.rateLimitsByLimitId.codex.spendControlReached=true]){
  const d=data();d.usage.rateLimitsByLimitId.codex.primary.usedPercent=0;deny(d);
  const r=await readCodexCliUsage({...options,queryUsage:async()=>d});
  assert.equal(r.state,'unavailable');assert.equal(r.reason,'codex-cli-subscription-blocked');assert.deepEqual(r.windows,[]);
 }
});
test('explicit native source uses Pi account binding without HTTP quota call or credential transfer',async()=>{
 const token=`a.${Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:'private-pi-id'}})).toString('base64url')}.z`;
 let reads=0;
 const r=await readPiOpenAIUsage({piCli:'C:/pi/cli.js',codexUsageCli:'C:/native/codex.exe',now,
 execute:async()=>({stdout:JSON.stringify({status:'ready',provider:'openai-codex',authType:'oauth',credentials:token})}),
 fetchImpl:()=>assert.fail('explicit native mode must not call old HTTP quota endpoint'),
 readCodexUsage:async args=>{reads++;assert.equal(args.expectedAccountId,'private-pi-id');assert.equal(args.executable,'C:/native/codex.exe');assert.ok(!JSON.stringify(args).includes(token));
  const d=data();d.usage.accountId='private-pi-id';return readCodexCliUsage({...args,queryUsage:async()=>d});}});
 assert.equal(reads,1);assert.equal(r.state,'observed');assert.equal(r.windows.length,1);
});
