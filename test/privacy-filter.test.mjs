import test from 'node:test';
import assert from 'node:assert/strict';
import {findPrivate,PrivacyVault,validatePrivacyRules} from '../src/runtime/privacy/privacy-filter.ts';

const memory=()=>{let saved;return {load:()=>saved,save:v=>{saved=structuredClone(v);},peek:()=>saved};};
const kinds=(text,terms=[])=>findPrivate(text,{terms}).map(f=>[f.kind,text.slice(f.start,f.end)]);

test('privacy filter: owner terms match across case and full-width forms',()=>{
  assert.deepEqual(kinds('Ask ALEX and ａｌｅｘ about 陳小明',['alex','陳小明']),[['term','ALEX'],['term','ａｌｅｘ'],['term','陳小明']]);
});

test('privacy filter: structured personal data is found',()=>{
  const text='mail a.b+c@example.co.uk, call 0912-345-678 or +886 912 345 678, office (02) 2345-6789, '
    +'ID A123456789, card 4111 1111 1111 1111, host 100.64.1.7, key sk-ant-abcdefgh1234, password=hunter2hunter2';
  assert.deepEqual(kinds(text).map(k=>k[0]),['email','phone','phone','phone','tw-id','card','ipv4','secret','secret']);
});

test('privacy filter: hashes, receipt ids, versions, timestamps and loopback stay untouched',()=>{
  const text=['sha256 4f21734bd8584989a9fa6cdeae9e95817c0ffee1234567890abcdef123456',
    'receipt claudereview-0123456789abcdef run-01 v1.2.3.4 node 22.11.0',
    'epoch 1764134400000 port 127.0.0.1:18020 date 2026-11-26 commit cdb111f',
    'invalid id A123456788 and non-Luhn 4111 1111 1111 1112'].join('\n');
  assert.deepEqual(kinds(text),[]);
});

test('privacy vault: stable placeholders, conversation-wide, restored locally',()=>{
  const store=memory(),vault=new PrivacyVault(store),rules={terms:['陳小明']};
  const a=vault.mask('陳小明 wrote to x@y.com',rules);
  assert.equal(a.text,'[PRIVATE_1] wrote to [PRIVATE_2]');assert.equal(a.masked,2);
  // Same value, same number, also after the host reopens the conversation.
  const reopened=new PrivacyVault(store);
  assert.equal(reopened.mask('again: x@y.com',rules).text,'again: [PRIVATE_2]');
  assert.deepEqual(reopened.restore('Reply to [PRIVATE_2] for [ private 1 ] and PRIVATE_1; ghost [PRIVATE_9]'),
    {text:'Reply to x@y.com for 陳小明 and 陳小明; ghost [PRIVATE_9]',unknown:['[PRIVATE_9]']});
  assert.ok(!JSON.stringify(a.text).includes('陳小明'));
});

// Review 2026-11-26 (Opus, finding 10): formats that were missed and harmless text that was caught.
test('privacy filter: common credential and number formats are caught',()=>{
  for(const text of ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdefgh','{"api_key": "AIzaSyD-abcdefghijklmnop1234567"}',
    'GEMINI_API_KEY=AIzaSyD-abcdefghijklmnop1234567','OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456',
    'token ghp_abcdefghijklmnopqrstuvwxyz0123456789','AKIAIOSFODNN7EXAMPLE','password: hunter2','password = "correct horse battery staple"'])
    assert.deepEqual(kinds(text).map(k=>k[0]),['secret'],text);
  assert.deepEqual(kinds('call 02 2345 6789 or 0223456789').map(k=>k[0]),['phone','phone']);
  assert.deepEqual(kinds('amex 3782 822463 10005').map(k=>k[0]),['card']);
  assert.deepEqual(kinds('José visited',['José']).map(k=>k[0]),['term'],'decomposed accents match a precomposed term');
});
test('privacy filter: timestamps, versions, private addresses, SSH remotes, type names and word parts are not private',()=>{
  const text=['build 20261126093015 job 20261126093016 epoch 1764134400','Python 3.12.1.0 and v1.2.3.4',
    'connect to 10.0.0.12, 192.168.1.20 or 172.16.0.5','remote git@github.com:owner/repo.git',
    'interface Login { password: string }','Alexandra and galexy'].join('\n');
  assert.deepEqual(kinds(text,['alex']),[]);
  assert.deepEqual(kinds('Alex said hi',['alex']).map(k=>k[1]),['Alex']);
});
test('privacy vault: placeholder-like text in the owner\'s own words cannot collide, and model-mangled forms restore',()=>{
  const vault=new PrivacyVault(memory());
  const masked=vault.mask('Literal [PRIVATE_1] in owner text and a@b.com',{terms:[]});
  assert.equal(masked.text,'Literal [PRIVATE_1] in owner text and [PRIVATE_2]');
  assert.equal(vault.restore(masked.text).text,'Literal [PRIVATE_1] in owner text and a@b.com');
  assert.deepEqual(vault.restore('PRIVATE-2 / [PRIVATE＿2] / ［PRIVATE_2］ / private_2 / [PRIVATE_02]'),
    {text:'a@b.com / a@b.com / a@b.com / private_2 / a@b.com',unknown:[]});
  // Spellings keep their own numbers.
  const v2=new PrivacyVault(memory()),m2=v2.mask('ALEX and alex',{terms:['alex']});
  assert.equal(v2.restore(m2.text).text,'ALEX and alex');
});

test('privacy rules: validated and deduplicated',()=>{
  assert.deepEqual(validatePrivacyRules({terms:[' Alex ','Alex']}),{terms:['Alex']});
  assert.throws(()=>validatePrivacyRules({terms:['a']}),/invalid-privacy-terms/);
  assert.throws(()=>validatePrivacyRules({terms:[],extra:1}),/invalid-privacy-rules/);
});

// Review fix 2026-11-26 (P1): packets embed file text as JSON strings; an escape must not hide a value after it.
test('privacy filter: values inside JSON-escaped text are found and the masked span covers them',()=>{
  const raw='notes\npassword = "hunter2hunter2"\ncall 0912-345-678\tor mail a@example.com';
  const text=JSON.stringify(raw);
  const found=kinds(text).map(k=>k[0]);
  assert.ok(found.includes('secret'),found.join());assert.ok(found.includes('phone'),found.join());assert.ok(found.includes('email'),found.join());
  for(const f of findPrivate(text,{terms:[]}))assert.ok(!/\n/.test(text.slice(f.start,f.end))||f.kind==='secret',text.slice(f.start,f.end));
  const vault=new PrivacyVault(memory()),masked=vault.mask(text,{terms:[]}).text;
  assert.ok(!masked.includes('hunter2hunter2')&&!masked.includes('0912-345-678')&&!masked.includes('a@example.com'),masked);
  assert.equal(JSON.parse(vault.restore(masked).text),raw,'restores to the same JSON');
});

test('privacy vault: batches persistence to one save per mask call',()=>{
  let saves=0,saved=[];
  const vault=new PrivacyVault({load:()=>saved,save:e=>{saves++;saved=e;}});
  const r=vault.mask('mail a@example.com or b@example.com or 0912-345-678',{terms:[]});
  assert.equal(r.masked,3);
  assert.equal(saves,1,'three new values persist in one save');
  assert.equal(vault.restore(r.text).text,'mail a@example.com or b@example.com or 0912-345-678');
  vault.mask('repeat a@example.com',{terms:[]});
  assert.equal(saves,1,'already-known values do not rewrite the store');
});
