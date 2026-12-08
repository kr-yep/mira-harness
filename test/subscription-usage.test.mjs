import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,existsSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {LegacySubscriptionTrialUsage} from '../src/usage/subscription-usage.mjs';
import {CodexTrialJournal} from '../qualification/lib/codex-subscription-trial.mjs';

function directory(t){
  const dir=mkdtempSync(join(tmpdir(),'mira-legacy-usage-'));
  t.after(()=>{assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-legacy-usage-'));rmSync(dir,{recursive:true,force:true});});
  return dir;
}
test('production usage reader creates no trial and observes later pending/unknown usage without changing it',t=>{
  const path=join(directory(t),'trial.sqlite'),reader=new LegacySubscriptionTrialUsage(path);
  assert.deepEqual(reader.entries(),[]);assert.equal(existsSync(path),false);
  const writer=new CodexTrialJournal(path);
  try{
    assert.deepEqual(reader.entries(),[]);
    const id=writer.reserve(writer.prompt());
    assert.deepEqual(reader.entries().map(r=>({...r})),[{sequence:1,state:'pending'}]);
    writer.settle(id,null);
    assert.deepEqual(reader.entries().map(r=>({...r})),[{sequence:1,state:'unknown'}]);
  }finally{writer.close();}
  const before=readFileSync(path);reader.close();
  assert.throws(()=>reader.entries(),/legacy-usage-reader-closed/);
  assert.deepEqual(readFileSync(path),before);
  const reopened=new LegacySubscriptionTrialUsage(path);
  try{assert.equal(reopened.entries()[0].state,'unknown');assert.deepEqual(Object.keys(reopened.entries()[0]),['sequence','state']);}
  finally{reopened.close();}
});
test('an existing malformed historical ledger fails closed instead of becoming an empty trial',t=>{
  const path=join(directory(t),'trial.sqlite'),db=new DatabaseSync(path);db.exec('CREATE TABLE unrelated(value TEXT)');db.close();
  const before=readFileSync(path),reader=new LegacySubscriptionTrialUsage(path);
  try{assert.throws(()=>reader.entries(),/no such table/);}finally{reader.close();}
  assert.deepEqual(readFileSync(path),before);
});
