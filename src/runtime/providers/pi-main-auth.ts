import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readCodexSubscriptionStatus } from '../../usage/codex-subscription-status.mjs';
import type { MainAuth } from '../main/main-journal.ts';
import { createModels, type Credential, type CredentialStore } from '@earendil-works/pi-ai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';

/** Reuse Pi OAuth, with fresh passive quota observation. No API-key fallback or credit changes. */
export function piMainAuth(piCli: string, acceptCredential: (credential: Credential) => void = () => {}): MainAuth {
  return async signal => {
    try {
      const {stdout} = await promisify(execFile)(process.execPath,
        [piCli,'auth','check','--provider','openai-codex','--json','--credentials','--no-refresh'],
        {windowsHide:true,timeout:20000,maxBuffer:65536,signal,env:{...process.env,PI_TELEMETRY:'0'}});
      const result = JSON.parse(stdout);
      if (result.status !== 'ready' || result.provider !== 'openai-codex' || result.authType !== 'oauth' ||
        typeof result.credentials !== 'string') throw new Error();
      const token = result.credentials;
      const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
      const raw = JSON.stringify({'openai-codex':{type:'oauth',access:token,expires:claims.exp*1000}});
      const status = await readCodexSubscriptionStatus({agentDir:'pi-main-memory-only',readAuth:async()=>raw,signal});
      const o = status.observation;
      if (!status.available || !o || !['plus','pro','prolite'].includes(o.plan) || o.accountMatches === false ||
        o.ordinaryUsageAllowed !== true || o.limitReached !== false || o.hasCredits !== false ||
        o.unlimitedCredits !== false || o.creditBalanceIsZero !== true) throw new Error();
      acceptCredential({type:'oauth',access:token,refresh:'',expires:claims.exp*1000});
      return {apiKey:token};
    } catch { throw new Error('pi-main-subscription-unavailable'); }
  };
}

/** pi-ai OAuth-only providers need a CredentialStore even with an explicit request token. */
export function piMainConnection(piCli: string) {
  let current: Credential | undefined;
  const credentials: CredentialStore = {
    read: async id => id === 'openai-codex' ? current : undefined,
    list: async () => current ? [{providerId:'openai-codex',type:'oauth'}] : [],
    modify: async () => { throw new Error('pi-login-refresh-required'); },
    delete: async () => { throw new Error('main-cannot-change-pi-login'); },
  };
  const models = createModels({credentials});models.setProvider(openaiCodexProvider());
  return {models,authorize:piMainAuth(piCli,credential => { current=credential; })};
}
