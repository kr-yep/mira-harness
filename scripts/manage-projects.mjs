import { readFileSync, writeFileSync, existsSync, lstatSync, readdirSync } from 'node:fs';
import { resolve, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Register or list Mira projects across one or more host config JSON files.
 * Usage:
 *   node scripts/manage-projects.mjs list --configs host1.json[,host2.json]
 *   node scripts/manage-projects.mjs add --configs host1.json[,host2.json] \
 *     --id my-app --title "My App" --root C:/path/to/my-app \
 *     [--readable .] [--writable .] [--ext .ts,.js,.mjs,.html,.css,.json,.md,.py]
 */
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

function seedFiles(root, exts) {
  const found = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && !entry.name.startsWith('.') && exts.includes(extname(entry.name).toLowerCase())) {
      found.push(entry.name);
      if (found.length >= 8) break;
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
const root = resolve(String(flags.root ?? ''));
if (!/^[a-zA-Z0-9_-]{1,120}$/.test(id) || !title || !existsSync(root) || !lstatSync(root).isDirectory()) {
  console.error('Invalid --id, --title, or --root directory.');
  process.exit(1);
}
const readableRoots = String(flags.readable ?? '.').split(',').map(s => s.trim()).filter(Boolean);
const writableRoots = String(flags.writable ?? '.').split(',').map(s => s.trim()).filter(Boolean);
const allowedExtensions = String(flags.ext ?? '.html,.js,.mjs,.ts,.css,.json,.md,.txt').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const files = seedFiles(root, allowedExtensions);
if (!files.length) {
  console.error('No matching readable seed files found in root directory for extensions:', allowedExtensions.join(','));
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

for (const cfgPath of configs) {
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  const existing = Array.isArray(cfg.projects) ? cfg.projects.find(p => p.id === id) : undefined;
  if (existing && !flags.replace) {
    console.error(`Project "${id}" already exists in ${cfgPath}; pass --replace to update it.`);
    process.exit(1);
  }
  if (existing?.documents === true && !flags.force) {
    console.error(`Refusing to overwrite documents project "${id}" in ${cfgPath} without --force.`);
    process.exit(1);
  }
  const projects = Array.isArray(cfg.projects) ? cfg.projects.filter(p => p.id !== id) : [];
  projects.push(projectEntry);
  cfg.projects = projects;
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  console.log(`Updated ${cfgPath}: ${existing ? 'replaced' : 'added'} project ${id} (${writablePaths.length} writable seed files) -> ${projectEntry.workspace.root}`);
}
