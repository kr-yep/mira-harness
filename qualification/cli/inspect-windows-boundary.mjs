// Developer-only read-only inspection, not a sandbox launcher or model tool.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const exec = promisify(execFile);
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); let temporary;
try {
  if (process.platform !== 'win32' || process.argv.length !== 2) throw new Error('inspection-platform-or-arguments');
  const directory = join(root, '.runtime'); await mkdir(directory, { recursive: true });
  temporary = await mkdtemp(join(directory, 'native-inspection-'));
  const source = join(root, 'qualification/native/WindowsBoundaryProbe.cs'); const binary = join(temporary, 'WindowsBoundaryProbe.exe');
  await exec('C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe',
    ['/nologo', '/target:exe', '/platform:x64', '/optimize+', `/out:${binary}`, source],
    { shell: false, windowsHide: true, timeout: 30000, maxBuffer: 64000 });
  const result = await exec(binary, ['inspect'], { shell: false, windowsHide: true, timeout: 10000, maxBuffer: 64000 });
  const value = JSON.parse(result.stdout);
  const keys = ['kind', 'x64AbiMatches', 'requiredApiExportsAvailable', 'lpacTokenQueryAvailable',
    'profileCreated', 'aclChanged', 'sandboxedChildStarted', 'isolationVerified', 'lpacQueryErrorCode', 'lpacQueryReturnLength'];
  if (Object.keys(value).length !== keys.length || Object.keys(value).some((key) => !keys.includes(key))
      || value.kind !== 'read-only-windows-boundary-inspection' || keys.slice(1, 8).some((key) => typeof value[key] !== 'boolean')
      || keys.slice(8).some((key) => !Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > 65536)
      || ['profileCreated', 'aclChanged', 'sandboxedChildStarted', 'isolationVerified'].some((key) => value[key])) throw new Error('invalid-inspection-result');
  const report = { ...value, sourceHash: createHash('sha256').update(await readFile(source)).digest('hex'), inferenceCalls: 0 };
  await writeFile(join(directory, 'windows-boundary-inspection.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch {
  console.log(JSON.stringify({ kind: 'blocked', reason: 'windows-read-only-inspection-unavailable', inferenceCalls: 0 }));
  process.exitCode = 1;
} finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
