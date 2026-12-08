// Explicit passive account observation only; no inference or OAuth refresh.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readCodexSubscriptionStatus } from '../src/usage/codex-subscription-status.mjs';
if (process.argv.length !== 2) throw new Error('subscription-status-takes-no-arguments');
const result = await readCodexSubscriptionStatus({ agentDir: process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi/agent') });
console.log(JSON.stringify(result, null, 2));
if (!result.available) process.exitCode = 1;
