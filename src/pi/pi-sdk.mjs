import { existsSync, realpathSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

// Reuse the installed Pi; never install packages or evaluate shell configuration.
export async function loadPiSDK() {
  const roots = process.env.PERSONAL_RUNTIME_PI_ROOT ? [resolve(process.env.PERSONAL_RUNTIME_PI_ROOT)] : [];
  for (const entry of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    roots.push(join(entry, 'node_modules/@earendil-works/pi-coding-agent'));
    for (const name of ['pi', 'pi.cmd']) {
      try { roots.push(resolve(dirname(realpathSync(join(entry, name))), '..')); } catch { /* next */ }
    }
  }
  const root = roots.find((p) => {
    try { return existsSync(join(p, 'dist/index.js'))
      && JSON.parse(readFileSync(join(p, 'package.json'), 'utf8')).name === '@earendil-works/pi-coding-agent'; }
    catch { return false; }
  });
  if (!root) throw new Error('pi-sdk-not-found-set-PERSONAL_RUNTIME_PI_ROOT');
  return { root, sdk: await import(pathToFileURL(join(root, 'dist/index.js')).href) };
}

// Operational use in memory only. Do not print auth results, exception bodies, or key values.
// No OAuth refresh, provider config, login, credential writes, or remote catalog refresh.
export async function resolveOpenRouterKey(sdk, runtimeDirectory) {
  if (process.env.OPENROUTER_API_KEY?.trim()) return process.env.OPENROUTER_API_KEY.trim();
  const runtime = await sdk.ModelRuntime.create({
    authPath: join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi/agent'), 'auth.json'),
    modelsPath: null, modelsStorePath: join(runtimeDirectory, 'auth-models.json'),
    refreshOnCreate: false, allowModelNetwork: false,
  });
  const signal = AbortSignal.timeout(5000);
  const status = await runtime.checkAuth('openrouter', { signal });
  if (status?.type !== 'api_key') throw new Error('openrouter-api-key-required');
  const resolution = await runtime.getAuth('openrouter', { signal });
  if (typeof resolution?.auth?.apiKey !== 'string' || !resolution.auth.apiKey.trim()) {
    throw new Error('openrouter-api-key-unavailable');
  }
  return resolution.auth.apiKey;
}
