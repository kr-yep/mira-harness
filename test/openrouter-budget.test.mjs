import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {OpenRouterBudget,utcBudgetPeriod} from '../src/runtime/usage/openrouter-budget.ts';
import {BudgetLedger} from '../src/usage/budget.mjs';
import {runBudgetCommand} from '../scripts/openrouter-budget.mjs';
const usd=n=>n*1_000_000;
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-month-budget-')),file=join(root,'budget.sqlite');
 let now=Date.parse('2026-10-31T23:59:59Z'),budget=new OpenRouterBudget(file,usd(50),()=>now);
 t.after(()=>{budget.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-month-budget-'));rmSync(root,{recursive:true,force:true});});
 return {root,file,get budget(){return budget;},setTime(value){now=Date.parse(value);},
  confirm(spent=0){return budget.confirmOpening({period:utcBudgetPeriod(now),scope:'account',openingSpentMicros:usd(spent),evidence:'owner-verified-opening:'+utcBudgetPeriod(now)});},
  reopen(){budget.close();budget=new OpenRouterBudget(file,usd(50),()=>now);}};
}
test('new ledger stays unknown until explicit account-wide opening; missing evidence never initializes',t=>{
 const f=fixture(t),r=f.budget.resources();assert.equal(r.state,'opening-required');assert.equal(r.availableUsd,null);
 assert.equal(r.spentUsd,null);assert.equal(r.monthlyLimitUsd,50);
 assert.throws(()=>f.budget.reserve({id:'one',task:'work',maxCostMicros:1}),/opening-required/);
 assert.throws(()=>f.budget.confirmOpening({period:'2026-10',scope:'account',openingSpentMicros:0}),/evidence-required/);
 assert.throws(()=>f.budget.confirmOpening({period:'2026-10',scope:'key',openingSpentMicros:0,evidence:'key-usage'}),/account-wide/);
 assert.throws(()=>f.budget.confirmOpening({period:'2026-09',scope:'account',openingSpentMicros:0,evidence:'old'}),/current-utc/);
 f.confirm(12);assert.equal(f.budget.resources().spentUsd,12);assert.equal(f.budget.resources().availableUsd,38);
 assert.equal(f.budget.resources().accountUsageObserved,false);
});
test('opening and receipt replay are idempotent, conflicting spend or provenance cannot replace history',t=>{
 const f=fixture(t);f.confirm(10);f.confirm(10);f.reopen();f.confirm(10);
 assert.throws(()=>f.confirm(0),/opening spend differs/);
 assert.throws(()=>f.budget.confirmOpening({period:'2026-10',scope:'account',openingSpentMicros:usd(10),evidence:'different'}),/evidence differs/);
 assert.equal(f.budget.reserve({id:'one',task:'work',maxCostMicros:usd(5)}).granted,true);
 assert.equal(f.budget.reserve({id:'one',task:'work',maxCostMicros:usd(5)}).reason,'duplicate-request');
 f.budget.settle('one',{actualCostMicros:usd(3),evidence:'provider-receipt'});
 assert.equal(f.budget.settle('one',{actualCostMicros:usd(3),evidence:'provider-receipt'}).duplicate,true);
 assert.equal(f.budget.resources().spentUsd,13);assert.equal(f.budget.resources().availableUsd,37);
});

test('near-limit notice includes unknown holds but never opens a new month or changes permission',t=>{
 const f=fixture(t);assert.equal(f.budget.resources().pressure.state,'unknown');f.confirm(40);
 assert.equal(f.budget.resources().pressure.state,'normal');
 f.budget.reserve({id:'hold',task:'work',maxCostMicros:usd(5)});
 assert.equal(f.budget.resources().pressure.state,'near-limit');assert.equal(f.budget.resources().pressure.notifyAtUsd,45);
 assert.equal(f.budget.resources().spentUsd,40);assert.equal(f.budget.resources().pendingUsd,5);
 f.budget.reserve({id:'hold2',task:'work',maxCostMicros:usd(5)});assert.equal(f.budget.resources().pressure.state,'at-limit');
 f.reopen();assert.equal(f.budget.resources().pressure.state,'at-limit');
 f.setTime('2026-11-01T00:00:00Z');assert.equal(f.budget.resources().pressure.state,'unknown');
 assert.throws(()=>f.budget.reserve({id:'new',task:'work',maxCostMicros:1}),/opening-required/);
});
test('all works and independent handles share 50 dollars including outside spend and unknown holds',t=>{
 const f=fixture(t);f.confirm(20);const other=new OpenRouterBudget(f.file,usd(50),()=>Date.parse('2026-10-31T23:59:59Z'));
 try{
  assert.equal(f.budget.reserve({id:'one',task:'first',maxCostMicros:usd(20)}).granted,true);
  assert.equal(other.reserve({id:'two',task:'second',maxCostMicros:usd(11)}).reason,'monthly-budget');
  f.budget.recordExternalExpense({id:'outside',period:'2026-10',costMicros:usd(8),evidence:'outside-receipt'});
  assert.equal(other.resources().availableUsd,2);assert.equal(other.resources().pendingUsd,20);
  assert.equal(other.resources().spentUsd,28);
  assert.equal(other.reserve({id:'two',task:'second',maxCostMicros:usd(2)}).granted,true);
 }finally{other.close();}
 f.reopen();assert.equal(f.budget.resources().availableUsd,0);assert.equal(f.budget.resources().pendingRequests,2);
});
test('UTC rollover requires a new opening and retains unknown old-month holds; work budgets do not become lifetime caps',t=>{
 const f=fixture(t);f.confirm();f.budget.reserve({id:'known',task:'work',maxCostMicros:usd(40)});
 f.budget.settle('known',{actualCostMicros:usd(40),evidence:'known-receipt'});
 f.budget.reserve({id:'unknown',task:'work',maxCostMicros:usd(10)});
 f.setTime('2026-11-01T00:00:00Z');assert.equal(f.budget.resources().period,'2026-11');
 assert.equal(f.budget.resources().availableUsd,null);assert.equal(f.budget.resources().pendingRequests,1);
 f.confirm(1);assert.equal(f.budget.resources().availableUsd,39);
 assert.equal(f.budget.reserve({id:'new',task:'work',maxCostMicros:usd(39)}).granted,true);
 assert.throws(()=>f.budget.reserve({id:'unknown',task:'work',maxCostMicros:usd(10)}),/reservation id conflict/);
 f.budget.settle('unknown',{actualCostMicros:usd(4),evidence:'late-receipt'});
 assert.equal(f.budget.resources().spentUsd,1);assert.equal(f.budget.resources().availableUsd,10);
});
test('overruns remain recorded and block new spending instead of being clamped',t=>{
 const f=fixture(t);f.confirm(49);f.budget.reserve({id:'one',task:'work',maxCostMicros:usd(1)});
 f.budget.settle('one',{actualCostMicros:usd(3),evidence:'actual-cost'});
 assert.equal(f.budget.resources().spentUsd,52);assert.equal(f.budget.resources().overrunUsd,2);
 assert.equal(f.budget.reserve({id:'two',task:'work',maxCostMicros:0}).reason,'monthly-budget');
});
test('outside expense replay is idempotent and conflicting evidence is rejected',t=>{
 const f=fixture(t);f.confirm();const item={id:'external',period:'2026-10',costMicros:usd(5),evidence:'external-receipt'};
 f.budget.recordExternalExpense(item);f.budget.recordExternalExpense(item);f.reopen();
 assert.equal(f.budget.resources().externalSpentUsd,5);assert.equal(f.budget.resources().availableUsd,45);
 assert.throws(()=>f.budget.recordExternalExpense({...item,costMicros:0}),/expense-conflict/);
});
test('an older ledger with another cap takes the current cap set by the owner and keeps its existing reservations',t=>{
 const f=fixture(t),path=join(f.root,'legacy.sqlite'),old=new BudgetLedger(path);
 old.openPeriod('2026-10',{openingSpentMicros:usd(2)});old.openTask('legacy',{limitMicros:usd(100)});
 old.reserve({id:'unconfirmed',period:'2026-10',task:'legacy',maxCostMicros:usd(7)});old.close();
 const adopted=new OpenRouterBudget(path);try{assert.equal(adopted.limitMicros,usd(50));}finally{adopted.close();}
 const preserved=new BudgetLedger(path,{limitMicros:usd(50)});try{assert.equal(preserved.snapshot('2026-10').pendingMicros,usd(7));
  assert.equal(preserved.snapshot('2026-10').committedMicros,usd(9));}finally{preserved.close();}
 assert.throws(()=>new OpenRouterBudget(join(f.root,'over.sqlite'),usd(51)),/exceeds-usd-50/);
});
test('host CLI reads and confirms a month without Pi login, inference or creating a new allowance on reopen',async t=>{
 const f=fixture(t),config=join(f.root,'host.json'),opening=join(f.root,'opening.json');
 writeFileSync(config,JSON.stringify({directory:'host-state',workId:'work',piCli:'missing-pi.js',sources:[],
  grant:{id:'main',provider:'openai-codex',model:'gpt-6-sol',maxCalls:1,expiresAt:1},
  openRouterBudget:{monthlyLimitMicros:usd(50)}}));
 const status=()=>runBudgetCommand(['--config',config,'--status']);
 assert.equal((await status()).state,'opening-required');
 writeFileSync(opening,JSON.stringify({period:new Date().toISOString().slice(0,7),scope:'account',openingSpentMicros:usd(6),evidence:'host-opening'}));
 await runBudgetCommand(['--config',config,'--confirm-opening',opening]);assert.equal((await status()).availableUsd,44);
 await runBudgetCommand(['--config',config,'--confirm-opening',opening]);assert.equal((await status()).availableUsd,44);
});
