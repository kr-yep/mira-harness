import {runPiAuthCheck} from './pi-auth-check.mjs';
import {createModels} from '@earendil-works/pi-ai';
import {anthropicProvider} from '@earendil-works/pi-ai/providers/anthropic';
import type {MainAuth} from '../main/main-journal.ts';

type Execute=(args:string[],signal?:AbortSignal)=>Promise<{stdout:string}>;
/** OAuth only. Capture credentials in memory; never log subprocess output or use API-key fallback. */
export function piAnthropicMainConnection(piCli:string,model='claude-opus-5-5',execute?:Execute) {
  const models=createModels();models.setProvider(anthropicProvider());
  if(typeof model!=='string'||!model.trim()||model.length>160||models.getModel('anthropic',model)?.id!==model)
    throw Error('main-model-not-in-installed-catalog');
  const authorize:MainAuth=async signal=>{
    try {
      const result=await runPiAuthCheck(piCli,'anthropic',{model,noRefresh:false,signal,execute});
      if(result.authType!=='oauth'||!result.credentials.startsWith('sk-ant-oat')||/[\r\n]/.test(result.credentials))throw Error();
      return {apiKey:result.credentials};
    }catch {throw Error('pi-anthropic-main-oauth-unavailable');}
  };
  return {models,authorize};
}
