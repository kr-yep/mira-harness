import { runPiAuthCheck } from './pi-auth-check.mjs';

/** Host-selected installed Pi entry point. Credentials stay in memory; errors never contain CLI output. */
export async function readPiOpenRouterCredential(piCli: string, signal?: AbortSignal): Promise<string> {
  try {
    const auth = await runPiAuthCheck(piCli,'openrouter',{signal});
    if (!auth.credentials.trim() || /[\r\n]/.test(auth.credentials)) throw new Error();
    return auth.credentials;
  } catch { throw new Error('pi-openrouter-credential-unavailable'); }
}
