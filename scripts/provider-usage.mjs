import {isAbsolute,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {piAnthropicMainConnection} from '../src/runtime/providers/pi-anthropic-main.ts';
import {readPiOpenAIUsage,readAnthropicUsage,readAgyUsage} from '../src/usage/provider-usage.mjs';

export async function runProviderUsage(args=process.argv.slice(2)){
  if(!args.length||args.includes('--help')){
    console.log('Mira provider-usage [--pi-cli ABS_JS --anthropic-model EXACT_ID] [--agy-executable ABS_EXE --cwd ABS_DIR]\n只查詢帳號額度，不送模型推論；不購買、重置或重試。CLI 可沿既有登入更新 OAuth，不變更帳號方案或付款設定。');return;
  }
  const values=new Map();
  for(let i=0;i<args.length;i++){
    if(!['--pi-cli','--anthropic-model','--agy-executable','--cwd'].includes(args[i])||values.has(args[i])||
      !args[i+1]||(args[i]!=='--anthropic-model'&&!isAbsolute(args[i+1])))throw Error('invalid-provider-usage-arguments');
    values.set(args[i],args[++i]);
  }
  if(values.has('--agy-executable')!==values.has('--cwd'))throw Error('agy-usage-cwd-required');
  if(values.has('--anthropic-model')&&!values.has('--pi-cli'))throw Error('anthropic-usage-pi-cli-required');
  const piCli=values.get('--pi-cli'),executable=values.get('--agy-executable'),cwd=values.get('--cwd');
  const anthropic=piCli?piAnthropicMainConnection(piCli,values.get('--anthropic-model')):undefined;
  const missing=route=>({schema:'mira-provider-usage-v1',route,state:'unconfigured',windows:[],inferenceCalls:0,admission:'observation-only'});
  const [openai,claude,agy]=await Promise.all([
    piCli?readPiOpenAIUsage({piCli}):missing('pi-openai'),
    anthropic?readAnthropicUsage({authorize:anthropic.authorize}):missing('pi-anthropic'),
    executable?readAgyUsage({executable,cwd}):missing('agy')]);
  const result={observedAt:new Date().toISOString(),kind:'provider-quota-observations',routes:{openai,claude,agy,
    googleAIStudio:{...missing('google-ai-studio'),reason:'project-quota-collector-not-connected',
      dashboard:'https://aistudio.google.com/usage',scope:'Google project; separate from agy subscription'}}};
  console.log(JSON.stringify(result,null,2));return result;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))
  runProviderUsage().catch(()=>{console.error('供應商額度查詢未完成；不會重試或啟用其他模型。');process.exitCode=1;});
