import readline from 'node:readline';
import { readdirSync, lstatSync, fstatSync, openSync, readSync, closeSync, realpathSync, existsSync } from 'node:fs';
import { resolve, join, extname, sep, relative } from 'node:path';

/**
 * Read-only local stdio MCP server for browsing, reading, and searching allowlisted
 * local project directories. Strictly skips hidden/secret files, symlinks, and binaries.
 * Usage: node scripts/dev-projects-mcp.mjs --root <dir1> [--root <dir2> ...]
 */
const roots = [];
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--root' && process.argv[i + 1]) {
    const dir = realpathSync(resolve(process.argv[++i]));
    if (lstatSync(dir).isDirectory()) roots.push(dir);
  }
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__', '.git', '.venv', 'venv', '.next', '.cache']);
const SECRET_NAME = /^(?:\.env.*|credentials?.*|secrets?.*|access\.json|.*(?:api[_-]?key|token|secret|password).*|id_rsa.*|id_ed25519.*|.*\.(?:pem|key|p12|pfx|sqlite|db))$/i;
const TEXT_EXTS = new Set(['.md', '.txt', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.html', '.css', '.py', '.rs', '.toml', '.yaml', '.yml', '.sh', '.ps1', '.sql', '.csv', '.xml', '.svg']);
const MAX_READ_BYTES = 32 * 1024;
const MAX_FILE_BYTES = 512 * 1024;

function isInside(file, root) {
  const f = process.platform === 'win32' ? file.toLowerCase() : file;
  const r = process.platform === 'win32' ? root.toLowerCase() : root;
  return f === r || f.startsWith(r + sep);
}

function isSafeSegment(name) {
  if (!name || name.startsWith('.') || SKIP_DIRS.has(name) || SECRET_NAME.test(name)) return false;
  // Reject Windows 8.3 short-name aliases (e.g. CREDEN~1.JSO) that could bypass blacklist checks
  if (/~\d+(?:\.|$)/.test(name)) return false;
  return true;
}

function resolveAllowedPath(relPath, rootIndex = 0, { expectFile = true } = {}) {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) throw Error('invalid-path');
  const root = roots[rootIndex];
  if (!root) throw Error('root-not-configured');
  const parts = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..' || !isSafeSegment(p))) throw Error('path-not-allowed');
  // Walk every segment to reject intermediate symlinks / junctions before opening
  let cur = root;
  for (const seg of parts) {
    cur = join(cur, seg);
    if (!existsSync(cur)) throw Error(expectFile ? 'file-not-found' : 'subdir-not-found');
    if (lstatSync(cur).isSymbolicLink()) throw Error('path-not-allowed');
  }
  const stat = lstatSync(cur);
  if (expectFile) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) throw Error('file-not-readable');
  } else {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('subdir-not-allowed');
  }
  const real = realpathSync(cur);
  if (!isInside(real, root)) throw Error('path-outside-root');
  // Re-check every resolved canonical segment against secret/hidden/alias rules
  const realParts = relative(root, real).replace(/\\/g, '/').split('/').filter(Boolean);
  if (!realParts.length || realParts.some(p => p === '.' || p === '..' || !isSafeSegment(p))) throw Error('path-not-allowed');
  return { real, stat };
}

function readBoundedVerifiedFile(filePath, expectedStat, maxBytes = MAX_FILE_BYTES) {
  const fd = openSync(filePath, 'r');
  try {
    const st = fstatSync(fd);
    // Bind opened file descriptor identity (dev/ino) to the verified lstat target to eliminate swap races
    if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes || st.dev !== expectedStat.dev || st.ino !== expectedStat.ino) {
      throw Error('file-not-readable');
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function readmeSummary(rootIndex, relDir) {
  for (const name of ['README.md', 'README.zh-TW.md', 'AGENTS.md']) {
    try {
      const { real, stat } = resolveAllowedPath(`${relDir}/${name}`, rootIndex, { expectFile: true });
      const raw = readBoundedVerifiedFile(real, stat, 65536);
      const line = raw.toString('utf8').split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
      return line.slice(0, 120);
    } catch {}
  }
  return '';
}

function listProjects() {
  const items = [];
  for (const [rootIndex, root] of roots.entries()) {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !isSafeSegment(entry.name)) continue;
      const full = join(root, entry.name);
      const subDirs = [];
      try {
        for (const sub of readdirSync(full, { withFileTypes: true })) {
          if (sub.isDirectory() && !sub.isSymbolicLink() && isSafeSegment(sub.name)) subDirs.push(sub.name);
        }
      } catch {}
      const directReadme = readmeSummary(rootIndex, entry.name);
      if (directReadme || !subDirs.length) {
        items.push({ rootIndex, path: entry.name, ...(directReadme ? { summary: directReadme } : {}) });
      } else {
        for (const sub of subDirs.slice(0, 40)) {
          const summary = readmeSummary(rootIndex, `${entry.name}/${sub}`);
          items.push({ rootIndex, path: `${entry.name}/${sub}`, ...(summary ? { summary } : {}) });
        }
      }
      if (items.length >= 200) break;
    }
  }
  return { roots: roots.map((r, i) => ({ rootIndex: i, name: r.split(/[\\/]/).pop() })), projects: items };
}

function readProjectFile(args) {
  const rootIndex = Number.isInteger(args.rootIndex) ? args.rootIndex : 0;
  const startLine = Number.isInteger(args.startLine) && args.startLine >= 1 ? args.startLine : 1;
  const maxLines = Number.isInteger(args.maxLines) && args.maxLines >= 1 && args.maxLines <= 300 ? args.maxLines : 150;
  const { real, stat } = resolveAllowedPath(String(args.path ?? ''), rootIndex, { expectFile: true });
  const raw = readBoundedVerifiedFile(real, stat, MAX_FILE_BYTES);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  if (text.includes('\0')) throw Error('binary-file-not-supported');
  const lines = text.split('\n');
  let slice = lines.slice(startLine - 1, startLine - 1 + maxLines).join('\n');
  if (Buffer.byteLength(slice, 'utf8') > MAX_READ_BYTES) {
    slice = Buffer.from(slice, 'utf8').subarray(0, MAX_READ_BYTES).toString('utf8') + '\n…[truncated]';
  }
  return { rootIndex, path: String(args.path), totalLines: lines.length, startLine, text: slice };
}

function searchProjects(args) {
  const query = String(args.query ?? '').trim();
  if (!query || query.length > 200 || /[\r\n\0]/.test(query)) throw Error('invalid-query');
  const needle = query.toLowerCase();
  const rootIndex = Number.isInteger(args.rootIndex) ? args.rootIndex : 0;
  const root = roots[rootIndex];
  if (!root) throw Error('root-not-configured');
  const subdir = typeof args.subdir === 'string' && args.subdir.trim() ? args.subdir.trim() : '';
  const base = subdir ? resolveAllowedPath(subdir, rootIndex, { expectFile: false }).real : root;

  const matches = [];
  let visited = 0;
  function walk(dir, depth) {
    if (visited > 3000 || matches.length >= 40 || depth > 6) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (visited > 3000 || matches.length >= 40) return;
      if (entry.isSymbolicLink() || !isSafeSegment(entry.name)) continue;
      const full = join(dir, entry.name);
      visited++;
      if (entry.isDirectory()) {
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink()) continue;
          const realDir = realpathSync(full);
          if (!isInside(realDir, root)) continue;
          const relParts = relative(root, realDir).replace(/\\/g, '/').split('/').filter(Boolean);
          if (relParts.some(p => !isSafeSegment(p))) continue;
          walk(realDir, depth + 1);
        } catch {}
        continue;
      }
      if (!entry.isFile() || !TEXT_EXTS.has(extname(entry.name).toLowerCase())) continue;
      try {
        const rel = relative(root, full).replace(/\\/g, '/');
        const { real, stat } = resolveAllowedPath(rel, rootIndex, { expectFile: true });
        const lines = readBoundedVerifiedFile(real, stat, MAX_FILE_BYTES).toString('utf8').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            matches.push({ rootIndex, path: relative(root, real).replace(/\\/g, '/'), line: i + 1, text: lines[i].slice(0, 240) });
            if (matches.length >= 40) return;
          }
        }
      } catch {}
    }
  }
  walk(base, 0);
  return { query, rootIndex, matches, truncated: matches.length >= 40 || visited > 3000 };
}

const TOOLS = [
  {
    name: 'list_projects',
    description: 'List readable owner projects and notes directories (read-only).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_project_file',
    description: 'Read a UTF-8 text file from an allowlisted owner project (read-only; skips secrets/binaries).',
    inputSchema: {
      type: 'object',
      properties: {
        rootIndex: { type: 'integer' },
        path: { type: 'string' },
        startLine: { type: 'integer' },
        maxLines: { type: 'integer' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_projects',
    description: 'Search text across allowlisted owner projects (read-only, bounded to 40 hits).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        rootIndex: { type: 'integer' },
        subdir: { type: 'string' },
      },
      required: ['query'],
    },
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  if (msg.method === 'notifications/initialized') return;
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  if (msg.method === 'initialize') {
    reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'dev-projects-readonly', version: '1.0.0' } });
    return;
  }
  if (msg.method === 'tools/list') {
    reply({ tools: TOOLS });
    return;
  }
  if (msg.method === 'tools/call') {
    try {
      const { name, arguments: args = {} } = msg.params ?? {};
      let out;
      if (name === 'list_projects') out = listProjects();
      else if (name === 'read_project_file') out = readProjectFile(args);
      else if (name === 'search_projects') out = searchProjects(args);
      else throw Error('unknown-tool:' + name);
      reply({ content: [{ type: 'text', text: JSON.stringify(out) }] });
    } catch (error) {
      reply({ isError: true, content: [{ type: 'text', text: String(error instanceof Error ? error.message : error) }] });
    }
  }
});
