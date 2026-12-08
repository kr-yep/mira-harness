import {mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadMainHost,readHostJson} from '../src/runtime/host/main-host.mjs';
import {assertMemoryLocation} from '../src/runtime/context/context-memory.ts';
import {OpenRouterBudget} from '../src/runtime/usage/openrouter-budget.ts';

// Trusted host entry only. Never registered as a Main/worker tool.
export async function runBudgetCommand(args) {
  if(args[0]!=='--config'||!args[1]||!['--status','--confirm-opening','--record-external'].includes(args[2])||
    args.length!==(args[2]==='--status'?3:4))throw Error('Usage: --config HOST --status | --confirm-opening FILE | --record-external FILE');
  const {options}=await loadMainHost(args[1]),policy=options.openRouterBudget;
  if(!policy||!Number.isSafeInteger(policy.monthlyLimitMicros))throw Error('openrouter-budget-policy-required');
  mkdirSync(options.directory,{recursive:true});
  const path=join(options.directory,'openrouter-budget.sqlite');assertMemoryLocation(path,options.workspace?.root);
  const budget=new OpenRouterBudget(path,policy.monthlyLimitMicros);
  try{
    if(args[2]!=='--status'){
      const input=await readHostJson(resolve(args[3]),options.workspace?.root);
      if(args[2]==='--confirm-opening')budget.confirmOpening(input);else budget.recordExternalExpense(input);
    }
    return budget.resources();
  }finally{budget.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{console.log(JSON.stringify(await runBudgetCommand(process.argv.slice(2)),null,2));}
  catch(error){console.error(error instanceof Error?error.message:'openrouter-budget-command-failed');process.exitCode=1;}
}
