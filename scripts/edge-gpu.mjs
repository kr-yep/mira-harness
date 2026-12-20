import {execFileSync} from 'node:child_process';
import {freemem} from 'node:os';
import {readLocalApiKey} from '../src/runtime/providers/local-main-connection.ts';

const BUSY_PERCENT = 35; // Match the Rust flow admission limit.

function readResources() {
  const freeRamMiB = Math.floor(freemem() / 1024 ** 2);
  try {
    const row = execFileSync('nvidia-smi', [
      '--query-gpu=memory.free,utilization.gpu', '--format=csv,noheader,nounits',
    ], {encoding: 'utf8', windowsHide: true, timeout: 2500}).split(/\r?\n/, 1)[0];
    const match = /^(\d+),\s*(\d+)$/.exec(row.trim());
    if (match && Number(match[2]) <= 100) {
      return {freeRamMiB, freeVramMiB: Number(match[1]), gpuBusyPercent: Number(match[2])};
    }
  } catch {
    // If the device is unavailable, Edge cannot establish that the GPU is idle.
  }
  return {freeRamMiB, freeVramMiB: 0, gpuBusyPercent: 100};
}

/** Track dispatch to an existing service without taking ownership of its process. */
export function createEdgeGpu({resources = readResources} = {}) {
  let leases = 0;
  let paused = false;
  let closed = false;

  const snapshot = () => ({...resources(), ready: !closed, paused: paused || closed});
  async function acquire(signal, timings) {
    signal?.throwIfAborted();
    if (closed || paused) throw Error('edge-local-dispatch-paused');
    if (resources().gpuBusyPercent >= BUSY_PERCENT) throw Error('edge-local-gpu-busy');
    if (timings) Object.assign(timings, {gpuLoad: 0, gpuQueue: 0});
    leases++;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      leases--;
    };
  }

  return {
    managed: false,
    snapshot,
    acquire,
    async releaseIdle() { return leases === 0; },
    async pause(value) {
      paused = value;
      return !paused || leases === 0;
    },
    async close() { closed = true; },
  };
}

/** Confirm the owner's loopback worker is ready before enabling local dispatch. */
export async function connectEdgeGpu(baseUrl, {apiKeyFile, fetchImpl = fetch} = {}) {
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}\/v1$/.test(baseUrl))
    throw Error('edge-local-loopback-required');
  const headers = apiKeyFile ? {authorization: 'Bearer ' + readLocalApiKey(apiKeyFile)} : undefined;
  let response;
  try {
    response = await fetchImpl(new URL(baseUrl + '/models'), {
      headers, redirect: 'error', signal: AbortSignal.timeout(3000),
    });
  } catch {
    throw Error('edge-local-worker-unavailable');
  }
  await response.body?.cancel();
  if (!response.ok) throw Error('edge-local-worker-unavailable');
  return createEdgeGpu();
}
