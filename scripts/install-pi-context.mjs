// Owner-requested installation. Adds one discovery shim, scoped to this repo.
// Never edit settings, credentials, sessions, or an unrelated existing file.
import { mkdir, readFile, writeFile, unlink, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function installContextShim({ root, agentDir, action }) {
  if (!['install', 'uninstall'].includes(action)) throw new Error('invalid-action');
  const target = join(agentDir, 'extensions/mira-context.ts');
  const entry = resolve(root, 'extensions/mira-context.ts').replaceAll('\\', '/');
  const shim = `// Mira local context projection. Runtime scope is the owning repo only.\nexport { default } from ${JSON.stringify(entry)};\n`;
  let current;
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16384) throw new Error('existing-extension-conflict');
    current = await readFile(target, 'utf8');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (current !== undefined && current !== shim) throw new Error('existing-extension-conflict');
  if (action === 'install' && current === undefined) { await mkdir(dirname(target), { recursive: true }); await writeFile(target, shim, { flag: 'wx' }); }
  if (action === 'uninstall' && current !== undefined) await unlink(target);
  return { kind: 'pi-context-installation', action, changed: action === 'install' ? current === undefined : current !== undefined,
    scope: 'this-repository-only', settingsChanged: false, sessionsChanged: false, credentialsChanged: false, requiresReload: true, inferenceCalls: 0 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  try {
    if (process.argv.length > 3) throw new Error('invalid-action');
    const report = await installContextShim({ root, agentDir: process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi/agent'), action: process.argv[2] ?? 'install' });
    await mkdir(join(root, '.runtime'), { recursive: true });
    await writeFile(join(root, '.runtime/pi-context-installation.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } catch {
    // A report write can fail after the shim operation; don't claim no change.
    console.log(JSON.stringify({ kind: 'incomplete', reason: 'pi-context-installation-incomplete-check-local-state', inferenceCalls: 0 })); process.exitCode = 1;
  }
}
