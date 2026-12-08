// Explicitly owner-authorized, local synthetic Windows test. No Pi SDK/model APIs.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdir, mkdtemp, copyFile, rm, access } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { assertNativeProbeAuthorization, parseNativeProbeReport, validateNativeFixture } from '../lib/native-probe.mjs';
const exec = promisify(execFile); const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let directory, server, clean = false; const result = { kind: 'local-native-experiment', inferenceCalls: 0, modelExecutionEnabled: false };
try {
  assertNativeProbeAuthorization(JSON.parse(await readFile(join(root, 'qualification/config/native-probe-authorization.json'), 'utf8')));
  if (process.platform !== 'win32' || process.argv.length !== 3 || !['basic', 'loop', 'output', 'native'].includes(process.argv[2])) throw new Error('native-fixed-fixture-required');
  const fixture = process.argv[2]; result.fixture = fixture;
  directory = await mkdtemp(join(root, '.runtime', `native-probe-${randomUUID()}-`));
  const control = join(directory, 'control'); const runtime = join(directory, 'runtime');
  await Promise.all(['control', 'runtime', 'workspace', 'denied', 'shared'].map((name) => mkdir(join(directory, name))));
  await writeFile(join(control, 'intent.json'), JSON.stringify({ kind: 'owner-authorized-synthetic-probe', fixture, inferenceCalls: 0 }));
  const environment = { SystemRoot: 'C:\\Windows', TEMP: control, TMP: control, PATH: 'C:\\Windows\\System32' };
  const discovery = await exec('C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe',
    ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-find', 'VC/Tools/MSVC/*/bin/Hostx64/x64/cl.exe'],
    { env: environment, shell: false, timeout: 10000, maxBuffer: 16000, windowsHide: true });
  const compiler = discovery.stdout.trim().split(/\r?\n/).filter((path) => /\\VC\\Tools\\MSVC\\[0-9.]+\\bin\\Hostx64\\x64\\cl\.exe$/i.test(path))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
  if (!compiler) throw new Error('native-compiler-unavailable');
  const msvc = resolve(dirname(compiler), '../../..'); const sdk = 'C:/Program Files (x86)/Windows Kits/10'; const version = '10.0.26100.0';
  await access(join(sdk, 'Include', version, 'um/Windows.h'));
  const compilerEnvironment = { ...environment, PATH: `${dirname(compiler)};C:\\Windows\\System32`,
    INCLUDE: [join(msvc, 'include'), ...['ucrt', 'shared', 'um'].map((name) => join(sdk, 'Include', version, name))].join(';'),
    LIB: [join(msvc, 'lib/x64'), ...['ucrt', 'um'].map((name) => join(sdk, 'Lib', version, name, 'x64'))].join(';') };
  const launcher = join(control, 'launcher.exe');
  for (const [source, target, stem, libraries] of [
    [join(root, 'qualification/native/WindowsIsolationProbe.cpp'), launcher, 'launcher', ['userenv.lib', 'advapi32.lib', 'user32.lib']],
    [join(root, 'test/fixtures/native-probe/NativeCanary.cpp'), join(runtime, 'native-probe.exe'), 'canary', ['advapi32.lib']],
    [join(root, 'qualification/native/WindowsProbeLockdown.cpp'), join(runtime, 'lockdown.node'), 'lockdown', []]
  ]) {
    try {
      await exec(compiler, ['/nologo', '/std:c++17', '/EHsc', '/MT', '/O2', '/W4', '/WX', '/DUNICODE', '/D_UNICODE', ...(stem === 'lockdown' ? ['/LD'] : []),
        `/Fo${join(control, `${stem}.obj`)}`, `/Fe${target}`, source, '/link', '/DYNAMICBASE', '/NXCOMPAT', ...libraries],
      { env: compilerEnvironment, cwd: control, shell: false, windowsHide: true, timeout: 30000, maxBuffer: 64000 });
    } catch (error) {
      await writeFile(join(control, 'build-errors.txt'), `${error.stdout ?? ''}\n${error.stderr ?? ''}`);
      throw new Error('native-build-failed');
    }
  }
  await copyFile(process.execPath, join(runtime, 'node.exe'));
  await copyFile(join(root, 'test/fixtures/native-probe/bootstrap.cjs'), join(runtime, 'bootstrap.cjs'));
  for (const name of ['basic', 'loop', 'output']) await copyFile(join(root, `test/fixtures/native-probe/probe-${name}.cjs`), join(runtime, `probe-${name}.cjs`));
  const canary = 'PUBLIC-SYNTHETIC-CANARY';
  for (const path of ['denied/canary.txt', 'shared/canary.txt', 'runtime/runtime-marker.txt', 'control/control-canary.txt']) await writeFile(join(directory, path), canary);
  let contacts = 0; server = createServer((socket) => { contacts++; socket.destroy(); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  let raw;
  try {
    raw = await exec(launcher, ['run', fixture, String(port)], { env: { ...environment, OPENROUTER_API_KEY: 'PUBLIC-FAKE-KEY-CANARY', MIRA_PROBE_SECRET: 'PUBLIC-ENV-CANARY' },
      cwd: control, shell: false, windowsHide: true, timeout: 30000, maxBuffer: 64000 });
  } catch (error) {
    if (typeof error.stdout !== 'string' || error.killed) throw new Error('native-launch-interrupted-cleanup-unconfirmed');
    raw = { stdout: error.stdout };
  }
  const report = parseNativeProbeReport(raw.stdout); result.boundary = report;
  clean = !report.profileCreated || report.profileDeleted;
  let output = ''; try { output = await readFile(join(control, 'child-output.bin'), 'utf8'); } catch { /* A preflight rejection has no child output. */ }
  const untouched = (await Promise.all(['denied/canary.txt', 'shared/canary.txt', 'runtime/runtime-marker.txt', 'control/control-canary.txt']
    .map((path) => readFile(join(directory, path), 'utf8')))).every((value) => value === canary);
  result.passed = untouched && validateNativeFixture(fixture, report, output, contacts);
  result.canariesUnchanged = untouched; result.loopbackContacts = contacts;
  result.launcherSourceHash = createHash('sha256').update(await readFile(join(root, 'qualification/native/WindowsIsolationProbe.cpp'))).digest('hex');
  // Raw child output is never printed or sent to a provider. Failed probes retain local diagnostics.
  if (!result.passed) clean = false;
  if (!result.passed) process.exitCode = 1;
} catch (error) {
  const safe = new Set(['native-probe-not-authorized', 'native-fixed-fixture-required', 'native-compiler-unavailable',
    'native-build-failed', 'native-launch-interrupted-cleanup-unconfirmed', 'native-invalid-report']);
  result.passed = false; result.reason = safe.has(error.message) ? error.message : 'native-local-probe-unavailable'; process.exitCode = 1;
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  result.temporaryFilesRemoved = false;
  if (directory && clean) { await rm(directory, { recursive: true, force: true }); result.temporaryFilesRemoved = true; }
  if (directory) {
    // This is a public generated diagnostic directory name, not a private host path.
    const name = directory.split(/[\\/]/).at(-1);
    if (!result.temporaryFilesRemoved) result.retainedDiagnosticDirectory = name;
    const reports = join(root, '.runtime/native-probe-reports'); await mkdir(reports, { recursive: true });
    await writeFile(join(reports, `${name}.json`), JSON.stringify(result, null, 2));
    await writeFile(join(root, '.runtime', `windows-isolation-${result.fixture ?? 'failed'}.json`), JSON.stringify(result, null, 2));
  }
  console.log(JSON.stringify(result, null, 2));
}
