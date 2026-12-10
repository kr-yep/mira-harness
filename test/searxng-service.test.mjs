import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { isLoopbackSearxng, startSearxngKeepAlive } from '../scripts/searxng-service.mjs';

const config = { enabled: true, searchProvider: 'searxng', searxngUrl: 'http://127.0.0.1:18080' };

function startWithFakeChild(t) {
  const child = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(), killed: false, exitCode: null, kill: t.mock.fn(),
  });
  const spawnFn = t.mock.fn(() => child);
  const log = t.mock.fn();
  const keepAlive = startSearxngKeepAlive(config, { platform: 'win32', spawnFn, log });
  return { child, spawnFn, log, keepAlive };
}

test('SearXNG keep-alive only recognizes enabled HTTP loopback configurations', () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    assert.equal(isLoopbackSearxng({ ...config, searxngUrl: `http://${host}:18080` }), true);
  }
  for (const webTools of [undefined, { ...config, enabled: false },
    { ...config, searchProvider: 'duckduckgo' }, { ...config, searchProvider: 'brave' }]) {
    assert.equal(isLoopbackSearxng(webTools), false);
  }
  for (const searxngUrl of ['https://localhost:18080', 'http://[::1', 18080,
    'http://search.example.org:18080', 'http://192.168.1.2:18080']) {
    assert.equal(isLoopbackSearxng({ ...config, searxngUrl }), false);
  }
});

test('unsupported platform or SearXNG configuration does not spawn WSL', t => {
  const spawnFn = t.mock.fn();
  assert.equal(startSearxngKeepAlive(config, { platform: 'linux', spawnFn }), null);
  for (const webTools of [undefined, { ...config, enabled: false },
    { ...config, searxngUrl: 'http://search.example.org:18080' }]) {
    assert.equal(startSearxngKeepAlive(webTools, { platform: 'win32', spawnFn }), null);
  }
  assert.equal(spawnFn.mock.callCount(), 0);
});

test('spawns one hidden WSL child and kills it only once', t => {
  const { child, spawnFn, keepAlive } = startWithFakeChild(t);
  assert.equal(spawnFn.mock.callCount(), 1);
  assert.deepEqual(spawnFn.mock.calls[0].arguments, [
    'wsl.exe', ['-d', 'Ubuntu-24.04', '-u', 'root', '--exec', 'sh', '-c',
      'i=0; while ! docker info >/dev/null 2>&1; do i=$((i+1)); [ "$i" -ge 30 ] && break; sleep 1; done; docker start "$1" >/dev/null && exec docker wait "$1"', '_', 'mira-searxng'],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
  ]);
  keepAlive.close();
  keepAlive.close();
  assert.equal(child.kill.mock.callCount(), 1);
});

test('an already exited WSL child is left alone', t => {
  const { child, log, keepAlive } = startWithFakeChild(t);
  child.exitCode = 0;
  child.emit('exit', 0, null);
  keepAlive.close();
  assert.equal(child.kill.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 0);
});

test('WSL spawn failures warn without throwing', t => {
  const failure = new Error('spawn wsl.exe ENOENT');
  const { child, log } = startWithFakeChild(t);
  assert.doesNotThrow(() => child.emit('error', failure));
  assert.equal(log.mock.callCount(), 1);
  assert.match(log.mock.calls[0].arguments[0], /SearXNG.*ENOENT/);

  const synchronousLog = t.mock.fn();
  assert.equal(startSearxngKeepAlive(config, {
    platform: 'win32', spawnFn: () => { throw failure; }, log: synchronousLog,
  }), null);
  assert.equal(synchronousLog.mock.callCount(), 1);
  assert.match(synchronousLog.mock.calls[0].arguments[0], /SearXNG.*ENOENT/);
});

test('unexpected WSL exit warns with trimmed stderr capped at 2048 characters', t => {
  const { child, log } = startWithFakeChild(t);
  const first = ' \nDocker unavailable';
  const second = 'x'.repeat(2048);
  child.stderr.emit('data', Buffer.from(first));
  child.stderr.emit('data', Buffer.from(second));
  child.stderr.emit('data', Buffer.from('extra output'));
  assert.doesNotThrow(() => child.emit('exit', 1, null));
  assert.equal(log.mock.callCount(), 1);
  const [warning] = log.mock.calls[0].arguments;
  assert.match(warning, /SearXNG.*1/);
  assert.ok(warning.endsWith(`。${(first + second).slice(0, 2048).trim()}`));
});

test('WSL exits after close do not warn for either a failure code or a signal', t => {
  for (const [code, signal] of [[1, null], [null, 'SIGTERM']]) {
    const { child, log, keepAlive } = startWithFakeChild(t);
    child.stderr.emit('data', Buffer.from('shutdown output'));
    keepAlive.close();
    child.emit('exit', code, signal);
    assert.equal(log.mock.callCount(), 0);
  }
});
