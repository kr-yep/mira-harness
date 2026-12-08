import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** Host-selected installed Pi entry point. Credentials stay in memory; errors never contain CLI output. */
export async function readPiOpenRouterCredential(piCli: string, signal?: AbortSignal): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(process.execPath,
      [piCli, 'auth', 'check', '--provider', 'openrouter', '--json', '--credentials', '--no-refresh'],
      { windowsHide: true, timeout: 20_000, maxBuffer: 65536, signal, env: { ...process.env, PI_TELEMETRY: '0' } });
    const auth = JSON.parse(stdout);
    if (auth.status !== 'ready' || auth.provider !== 'openrouter' || typeof auth.credentials !== 'string' ||
        !auth.credentials.trim() || /[\r\n]/.test(auth.credentials)) throw new Error();
    return auth.credentials;
  } catch { throw new Error('pi-openrouter-credential-unavailable'); }
}
