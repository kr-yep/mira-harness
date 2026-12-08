import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {callUsage,recordCallWindow,initializeCallWindows,validateCallWindow} from '../src/runtime/usage/call-window.ts';

test('legacy unclassified attempts remain counted in daily views; observing resources never opens a new period',()=>{
 const db=new DatabaseSync(':memory:');try{
  db.exec('CREATE TABLE calls (id TEXT PRIMARY KEY,grantId TEXT)');initializeCallWindows(db);
  db.exec("INSERT INTO calls VALUES ('old','daily'),('dated','daily'),('other','other')");
  const grant={id:'daily',maxCalls:2,window:'utc-day'},now=Date.UTC(2026,9,8);
  recordCallWindow(db,'dated',grant,now);
  assert.equal(callUsage(db,'calls',grant,now).counted,2);
  assert.equal(callUsage(db,'calls',grant,now+86400000).counted,1);
  assert.equal(callUsage(db,'calls',{...grant,window:undefined},now+86400000).counted,2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM call_windows').get().n,1);
  assert.throws(()=>validateCallWindow('monthly'),/invalid-call-window/);
  assert.throws(()=>callUsage(db,'calls',grant,NaN),/invalid-call-window-time/);
 }finally{db.close();}
});
