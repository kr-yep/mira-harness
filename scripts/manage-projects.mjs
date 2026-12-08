import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, lstatSync, realpathSync, readdirSync } from 'node:fs';
import { resolve, join, extname, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * Register or list Mira projects across one or more host config JSON files.
 * Pre-validates all target files before performing atomic temp-file writes.
 */
const SECRET_FILE = /^(?:node_modules|vendor|credentials?(?:[.-].*)?|secrets?(?:[.-].*)?|access\.json|id_rsa|id_ed25519)$/i;

function parseArgs(argv) {
  const cmd = argv[2];
  const flags = {};
  for (let i = 3; i < argv.length; i++) {
    if (argv[i] === '--replace' || argv[i] === '--force') {
      flags[argv[i].slice(2)] = true;
    } else if (argv[i].startsWith('--') && argv[i + 1] !== undefined) {
      flags[argv[i].slice(2)] = argv[++i];
    }
  }
  return { cmd, flags };
}

function seedFilesFromReadable(root, readableRoots, exts) {
  const found = [];
  for (const r of readableRoots) {
    const dir = r === '.' ? root : resolve(root, r);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.') || SECRET_FILE.test(entry.name)) continue;
      if (!exts.includes(extname(entry.name).toLowerCase())) continue;
      const rel = r === '.' ? entry.name : `${r}/${entry.name}`;
      if (!found.includes(rel)) found.push(rel);
      if (found.length >= 8) return found;
    }
  }
  return found;
}

const { cmd, flags } = parseArgs(process.argv);
const configs = String(flags.configs ?? '').split(',').map(s => s.trim()).filter(Boolean).map(p => resolve(p));
if (!configs.length || !['list', 'add'].includes(cmd)) {
  console.error('Usage: node scripts/manage-projects.mjs <list|add> --configs <a.json,b.json> [--id ... --title ... --root ...]');
  process.exit(1);
}

if (cmd === 'list') {
  for (const cfgPath of configs) {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    console.log(cfgPath);
    for (const p of cfg.projects ?? []) {
      console.log(`  - ${p.id} (${p.title}) -> ${p.workspace?.root ?? 'no-workspace'}`);
    }
  }
  process.exit(0);
}

const id = String(flags.id ?? '').trim();
const title = String(flags.title ?? '').trim();
const rawRoot = String(flags.root ?? '').trim();
if (!/^[a-zA-Z0-9_-]{1,120}$/.test(id) || !title || !rawRoot || !existsSync(resolve(rawRoot)) || !lstatSync(resolve(rawRoot)).isDirectory()) {
  console.error('Invalid --id, --title, or explicit --root directory.');
  process.exit(1);
}
const root = realpathSync(resolve(rawRoot));
const readableRoots = String(flags.readable ?? '.').split(',').map(s => s.trim()).filter(Boolean);
const writableRoots = String(flags.writable ?? '.').split(',').map(s => s.trim()).filter(Boolean);
const isSafePolicySubpath = rel => {
  if (rel === '.') return true;
  if (!rel || rel.includes('\0') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.replace(/\\/g, '/').split('/');
  return parts.every(p => p && p !== '.' && p !== '..' && !p.startsWith('.') && !SECRET_FILE.test(p));
};
if (!readableRoots.length || !readableRoots.every(isSafePolicySubpath) || !writableRoots.every(isSafePolicySubpath)) {
  console.error('Invalid --readable or --writable policy path.');
  process.exit(1);
}
const allowedExtensions = String(flags.ext ?? '.html,.js,.mjs,.ts,.css,.json,.md,.txt').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const files = seedFilesFromReadable(root, readableRoots, allowedExtensions);
if (!files.length) {
  console.error('No matching readable seed files found under readableRoots for extensions:', allowedExtensions.join(','));
  process.exit(1);
}
const checkScript = fileURLToPath(new URL('./check-web-workspace.mjs', import.meta.url)).replace(/\\/g, '/');
const writableUnderRoot = file => writableRoots.some(r => r === '.' || file === r || file.startsWith(r + '/'));
const writablePaths = files.filter(writableUnderRoot);

const projectEntry = {
  id,
  title,
  sources: [],
  workspace: {
    root: root.replace(/\\/g, '/'),
    files,
    writablePaths,
    execution: 'trusted-local',
    filePolicy: {
      readableRoots,
      writableRoots,
      allowedExtensions,
      excludedPaths: [],
      maxFiles: 256,
    },
    checks: [{
      id: 'syntax-and-utf8',
      description: 'Verify UTF-8 encoding, JSON parsing, and JS syntax on changed files.',
      executable: process.execPath,
      args: [checkScript],
      timeoutMs: 15000,
    }],
  },
  knowledge: { scope: 'project' },
};

// Pre-validate EVERY config file before writing any of them (all-or-nothing batch with rollback)
const staged = configs.map(cfgPath => {
  const original = readFileSync(cfgPath, 'utf8');
  const cfg = JSON.parse(original);
  const existing = Array.isArray(cfg.projects) ? cfg.projects.filter(p => p.id === id) : [];
  if (existing.length && !flags.replace) {
    console.error(`Project "${id}" already exists in ${cfgPath}; pass --replace to update it.`);
    process.exit(1);
  }
  if (existing.some(p => p.documents === true) && !flags.force) {
    console.error(`Refusing to overwrite documents project "${id}" in ${cfgPath} without --force.`);
    process.exit(1);
  }
  const projects = Array.isArray(cfg.projects) ? cfg.projects.filter(p => p.id !== id) : [];
  projects.push(projectEntry);
  cfg.projects = projects;
  return { cfgPath, original, replaced: existing.length > 0, body: JSON.stringify(cfg, null, 2) + '\n', tmp: join(dirname(cfgPath), `.manage-projects-${randomUUID()}.tmp`) };
});

const committed = [];
try {
  for (const item of staged) writeFileSync(item.tmp, item.body, { encoding: 'utf8', flag: 'wx' });
  for (const item of staged) {
    renameSync(item.tmp, item.cfgPath);
    committed.push(item);
  }
} catch (error) {
  for (const item of committed) {
    try { writeFileSync(item.cfgPath, item.original, 'utf8'); } catch (rbErr) {
      console.error(`Rollback failed for ${item.cfgPath}:`, rbErr);
    }
  }
  throw error;
} finally {
  for (const item of staged) {
    try { if (existsSync(item.tmp)) unlinkSync(item.tmp); } catch {}
  }
}
for (const item of staged) {
  console.log(`Updated ${item.cfgPath}: ${item.replaced ? 'replaced' : 'added'} project ${id} (${writablePaths.length} writable seed files) -> ${projectEntry.workspace.root}`);
}
