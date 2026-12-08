import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectOpenRouterReadiness } from '../src/runtime/delegation/openrouter-readiness.mjs';

// Trusted host CLI, never exposed as a Main or worker tool.
export async function runOpenRouterStatusCommand(args, dependencies = {}) {
  if (args.length !== 2 || args[0] !== '--pi-cli' || typeof args[1] !== 'string' || !args[1].trim()) {
    throw new Error('Usage: --pi-cli PATH');
  }
  return inspectOpenRouterReadiness({ ...dependencies, piCli: resolve(args[1]) });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await runOpenRouterStatusCommand(process.argv.slice(2)), null, 2)); }
  catch { console.error('openrouter-status-command-failed: expected --pi-cli PATH'); process.exitCode = 1; }
}
