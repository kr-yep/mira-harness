import test from 'node:test';
import assert from 'node:assert/strict';
import {connectEdgeGpu, createEdgeGpu} from '../scripts/edge-gpu.mjs';

test('external worker observes GPU pressure, leases and pause without stopping the service', async () => {
  let busy = 34;
  const gpu = createEdgeGpu({resources: () => ({
    freeRamMiB: 16_000, freeVramMiB: 4000, gpuBusyPercent: busy,
  })});
  assert.equal(gpu.managed, false);
  assert.deepEqual(gpu.snapshot(), {
    freeRamMiB: 16_000, freeVramMiB: 4000, gpuBusyPercent: 34, ready: true, paused: false,
  });
  const timings = {};
  const first = await gpu.acquire(undefined, timings);
  const second = await gpu.acquire();
  assert.deepEqual(timings, {gpuLoad: 0, gpuQueue: 0});
  assert.equal(await gpu.pause(true), false);
  await assert.rejects(gpu.acquire(), /dispatch-paused/);
  first();
  first();
  assert.equal(await gpu.releaseIdle(), false);
  second();
  assert.equal(await gpu.releaseIdle(), true);
  assert.equal(await gpu.pause(false), true);
  busy = 35;
  await assert.rejects(gpu.acquire(), /gpu-busy/);
  busy = 34;
  await assert.rejects(gpu.acquire(AbortSignal.abort()), {name: 'AbortError'});
  await gpu.close();
  assert.equal(gpu.snapshot().ready, false);
  assert.equal(gpu.snapshot().paused, true);
  await assert.rejects(gpu.acquire(), /dispatch-paused/);
});

test('external worker readiness accepts loopback only and disallows redirects', async () => {
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    assert.equal(String(url), 'http://127.0.0.1:18020/v1/models');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    return Response.json({data: [{id: 'local-worker'}]});
  };
  const options = {fetchImpl};
  await assert.rejects(connectEdgeGpu('http://example.com:18020/v1', options), /loopback-required/);
  await assert.rejects(connectEdgeGpu('http://127.0.0.1:18020/v1?x=1', options), /loopback-required/);
  const gpu = await connectEdgeGpu('http://127.0.0.1:18020/v1', options);
  assert.equal(gpu.managed, false);
  assert.equal(calls, 1);
  await assert.rejects(connectEdgeGpu('http://127.0.0.1:18020/v1', {
    fetchImpl: async () => Response.redirect('http://example.com/'),
  }), /worker-unavailable/);
});
