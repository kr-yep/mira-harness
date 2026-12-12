import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {buildCliUpdateArgs, maybeRunCliUpdateCheck} from '../src/runtime/host/cli-update-check.ts';

const scriptFile = fileURLToPath(new URL('../scripts/update-clis.ps1', import.meta.url));
const root = dirname(dirname(scriptFile));
const defaultArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', scriptFile];

test('CLI update passes PowerShell arguments as separate values', () => {
  const stateDir = join(root, 'state with spaces', 'cli-update');
  assert.deepEqual(buildCliUpdateArgs(scriptFile), defaultArgs);
  assert.deepEqual(buildCliUpdateArgs(scriptFile, {stateDir}), [...defaultArgs, '-StateDir', stateDir]);
  assert.deepEqual(buildCliUpdateArgs(scriptFile, {skipBinaries: true}), [...defaultArgs, '-SkipBinaries']);
  assert.deepEqual(buildCliUpdateArgs(scriptFile, {stateDir, skipBinaries: true}), [...defaultArgs, '-StateDir', stateDir, '-SkipBinaries']);
});

function watchSpawn(t) {
  const spawn = t.mock.method(childProcess, 'spawn', () => { throw new Error('Unexpected CLI update launch'); });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  return spawn;
}

test('CLI update does not spawn under NODE_TEST_CONTEXT', (t) => {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  assert.ok(fs.existsSync(scriptFile));
  const spawn = watchSpawn(t);
  maybeRunCliUpdateCheck(root);
  assert.equal(spawn.mock.callCount(), 0);
});

test('CLI update does not spawn when its script is missing', {skip: process.platform !== 'win32'}, (t) => {
  const spawn = watchSpawn(t);
  for (const key of ['NODE_TEST_CONTEXT', 'MIRA_DISABLE_CLI_UPDATE_CHECK']) {
    const value = process.env[key];
    delete process.env[key];
    if (value !== undefined) t.after(() => { process.env[key] = value; });
  }
  const missingScript = 'scripts/update-clis.missing.ps1';
  assert.equal(fs.existsSync(join(root, missingScript)), false);
  maybeRunCliUpdateCheck(root, missingScript);
  assert.equal(spawn.mock.callCount(), 0);
});

test('CLI update script has portable parameters and checks only the supported packages', () => {
  const script = fs.readFileSync(scriptFile, 'utf8');
  assert.doesNotMatch(script, /[a-z]:[\\/]Users[\\/]/i);
  assert.doesNotMatch(script, /@google\/gemini-cli|\bgemini\s+--version/i);
  assert.match(script, /\[string\]\s*\$StateDir\b/);
  assert.match(script, /\[switch\]\s*\$SkipBinaries\b/);
});

test('Windows PowerShell parses the CLI update script without errors', {skip: process.platform !== 'win32'}, () => {
  childProcess.execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `
    $parseErrors = $null
    [System.Management.Automation.Language.Parser]::ParseFile($env:MIRA_TEST_CLI_UPDATE_SCRIPT, [ref]$null, [ref]$parseErrors) | Out-Null
    if ($parseErrors.Count) { $parseErrors | Out-String | Write-Error; exit 1 }
  `], {env: {...process.env, MIRA_TEST_CLI_UPDATE_SCRIPT: scriptFile}, windowsHide: true});
});
