import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Lightweight deterministic workspace check for web UI projects:
 * verifies UTF-8 text without NUL, valid JSON, and valid JS/MJS syntax via `node --check`.
 */
const base = resolve(process.cwd());
const decoder = new TextDecoder('utf-8', { fatal: true });
let checked = 0;

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw Error('symlink-forbidden:' + entry.name);
    if (stat.isDirectory()) { walk(full); continue; }
    if (!stat.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (!['.html', '.js', '.mjs', '.css', '.json', '.md', '.txt'].includes(ext)) continue;
    const text = decoder.decode(readFileSync(full));
    if (text.includes('\0')) throw Error('nul-byte-forbidden:' + entry.name);
    if (ext === '.json') JSON.parse(text);
    if (ext === '.js' || ext === '.mjs') {
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe', windowsHide: true });
    }
    checked++;
  }
}

walk(base);
console.log(JSON.stringify({ ok: true, checkedFiles: checked }));
