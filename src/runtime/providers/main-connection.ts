import {piMainConnection} from './pi-main-auth.ts';
import {piAnthropicMainConnection} from './pi-anthropic-main.ts';
import {localMainConnection,type LocalMainConfig} from './local-main-connection.ts';
import {claudeCliMainConnection,type ClaudeCliMainConfig} from './claude-cli-main.ts';
import {agyCliMainConnection,type AgyCliMainConfig} from './agy-cli-main.ts';
import {openrouterMainConnection} from './openrouter-main.ts';
import type {Models} from '@earendil-works/pi-ai';
import type {MainAuth} from '../main/main-journal.ts';

/** Connection capabilities describe the implemented route, never login/quota or every catalog model. */
export type MainConnection={models:Models;authorize:MainAuth;configIdentity?:string;route:Readonly<{
  id:'pi-subscription'|'local-openai'|'claude-cli'|'agy-cli'|'openrouter-paid';kind:'model-gateway';provider:'openai-codex'|'anthropic'|'local-openai'|'claude-cli'|'agy-cli'|'openrouter';
  tools:'host-registry';conversation:'host-durable';metering:'per-inference';
  cancellation:'abort-best-effort';paidFallback:false;
}>};

/** Trusted host factory. Agent-session workers are not interchangeable with a Main inference provider.
 * Construction is passive: the existing Pi authorization function checks credentials/quota at send time.
 */
export function createMainConnection(options:{provider:string;piCli?:string;model?:string;localMain?:LocalMainConfig;claudeCliMain?:ClaudeCliMainConfig;agyCliMain?:AgyCliMainConfig;
  openrouterMain?:{budgetPath:string;limitMicros:number}}):MainConnection {
  if(options.provider==='openrouter'){
    if(options.localMain!==undefined||options.claudeCliMain!==undefined||options.agyCliMain!==undefined)throw Error('local-main-config-provider-mismatch');
    if(!options.openrouterMain)throw Error('openrouter-main-budget-required');
    if(typeof options.piCli!=='string'||!options.piCli.trim())throw Error('host-path-required');
    const c=openrouterMainConnection({piCli:options.piCli,...options.openrouterMain});
    return {models:c.models,authorize:c.authorize,route:Object.freeze({id:'openrouter-paid',kind:'model-gateway',provider:'openrouter',
      tools:'host-registry',conversation:'host-durable',metering:'per-inference',cancellation:'abort-best-effort',paidFallback:false})};
  }
  if(options.provider==='agy-cli'){
    if(options.localMain!==undefined||options.claudeCliMain!==undefined)throw Error('local-main-config-provider-mismatch');
    if(options.agyCliMain===undefined)throw Error('agy-cli-main-config-required');
    return agyCliMainConnection(options.agyCliMain);
  }
  if(options.agyCliMain!==undefined)throw Error('agy-cli-main-config-provider-mismatch');
  if(options.provider==='claude-cli'){
    if(options.localMain!==undefined)throw Error('local-main-config-provider-mismatch');
    if(options.claudeCliMain===undefined)throw Error('claude-cli-main-config-required');
    return claudeCliMainConnection(options.claudeCliMain);
  }
  if(options.claudeCliMain!==undefined)throw Error('claude-cli-main-config-provider-mismatch');
  if(options.provider==='local-openai')return localMainConnection(options.localMain as LocalMainConfig);
  if(!['openai-codex','anthropic'].includes(options.provider))throw Error('main-cli-requires-configured-pi-subscription');
  if(options.localMain!==undefined)throw Error('local-main-config-provider-mismatch');
  if(typeof options.piCli!=='string'||!options.piCli.trim())throw Error('host-path-required');
  if(options.provider==='anthropic')return {...piAnthropicMainConnection(options.piCli,options.model),route:Object.freeze({id:'pi-subscription',kind:'model-gateway',
    provider:'anthropic',tools:'host-registry',conversation:'host-durable',metering:'per-inference',cancellation:'abort-best-effort',paidFallback:false})};
  return {...piMainConnection(options.piCli),route:Object.freeze({id:'pi-subscription',kind:'model-gateway',
    provider:'openai-codex',tools:'host-registry',conversation:'host-durable',metering:'per-inference',
    cancellation:'abort-best-effort',paidFallback:false})};
}
