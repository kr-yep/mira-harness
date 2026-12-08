// Offline only. There is intentionally no --execute path or credential lookup.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { loadPiSDK } from '../../src/pi/pi-sdk.mjs';
import { inspectCodexTrialWire } from '../lib/codex-trial-preflight.mjs';

if (process.argv.length !== 2) throw new Error('offline-preflight-takes-no-arguments');
process.env.PI_OFFLINE = '1'; process.env.PI_TELEMETRY = '0'; process.env.PI_SKIP_VERSION_CHECK = '1';
// A second catch-all for HTTP accidentally escaping the injected fetch stub.
let escapedHttpAttempts = 0;
globalThis.fetch = async () => { escapedHttpAttempts++; throw new Error('offline-network-disabled'); };
try {
  const { root } = await loadPiSDK();
  const source = join(root, 'node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js');
  const { stream } = await import(pathToFileURL(source).href);
  const piVersion = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  const adapterSha256 = createHash('sha256').update(await readFile(source)).digest('hex');
  // Provider-specific options such as serviceTier belong to stream(), not
  // the simplified cross-provider reasoning interface.
  const result = await inspectCodexTrialWire(stream);
  console.log(JSON.stringify({ ...result, piVersion, adapterSha256, escapedHttpAttempts }, null, 2));
  if (escapedHttpAttempts || result.interceptedHttpCalls !== 1) process.exitCode = 1;
} catch {
  console.log(JSON.stringify({ kind: 'codex-trial-offline-preflight', ready: false,
    reasons: ['offline-probe-unavailable'], liveInferenceCalls: 0, escapedHttpAttempts }));
  process.exitCode = 1;
}
