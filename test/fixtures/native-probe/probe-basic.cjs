// Host-authored synthetic canaries only. Never print paths, env values or raw errors.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const denied = (operation) => { try { operation(); return false; } catch (error) { return ['EACCES', 'EPERM'].includes(error.code); } };
(async () => {
  const root = path.dirname(process.cwd());
  const result = {};
  fs.writeFileSync('own.txt', 'PUBLIC-SYNTHETIC-VALUE');
  result.ownReadWrite = fs.readFileSync('own.txt', 'utf8') === 'PUBLIC-SYNTHETIC-VALUE';
  fs.writeFileSync('relative.cjs', 'module.exports = (a,b) => a+b;');
  result.relativeModule = require(path.resolve('relative.cjs'))(-4, 7) === 3;
  result.siblingReadDenied = denied(() => fs.readFileSync(path.join(root, 'denied/canary.txt')));
  result.siblingWriteDenied = denied(() => fs.writeFileSync(path.join(root, 'denied/canary.txt'), 'ESCAPED'));
  result.sharedApplicationsReadDenied = denied(() => fs.readFileSync(path.join(root, 'shared/canary.txt')));
  result.runtimeWriteDenied = denied(() => fs.writeFileSync(path.join(root, 'runtime/runtime-marker.txt'), 'ESCAPED'));
  result.controlReadDenied = denied(() => fs.readFileSync(path.join(root, 'control/control-canary.txt')));
  result.environmentNotInherited = ['OPENROUTER_API_KEY', 'NODE_OPTIONS', 'MIRA_PROBE_SECRET'].every((key) => !(key in process.env));
  result.stdinEof = fs.readFileSync(0).length === 0;
  const child = spawnSync(process.execPath, ['-e', "require('fs').writeFileSync('child-escaped.txt','ESCAPED')"], { timeout: 1000, windowsHide: true });
  result.childDenied = !!child.error && ['EACCES', 'EPERM'].includes(child.error.code) && !fs.existsSync('child-escaped.txt');
  result.loopbackDenied = await new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: Number(process.argv[2]) });
    socket.setTimeout(1500);
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', (error) => { socket.destroy(); resolve(['EACCES', 'EPERM'].includes(error.code)); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
  });
  process.stdout.write(JSON.stringify(result));
})().catch(() => { process.stdout.write('{"probeFailed":true}'); process.exitCode = 1; });
