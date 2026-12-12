import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';

/** Event-driven CLI/model-catalog refresh trigger. There is no fixed-time schedule:
 * opening a conversation starts a detached background check; the script itself enforces
 * the 24h check limit, the single-instance lock, and the daily model-catalog cadence.
 * It never blocks or fails the conversation, and never runs when the script is missing. */

const CLI_UPDATE_SCRIPT='scripts/update-clis.ps1';
let running=false;

type CliUpdateOptions = { stateDir?: string; skipBinaries?: boolean };

export function buildCliUpdateArgs(file: string, options?: CliUpdateOptions): string[] {
  return [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', file,
    ...(options?.stateDir ? ['-StateDir', options.stateDir] : []),
    ...(options?.skipBinaries ? ['-SkipBinaries'] : []),
  ];
}

export function maybeRunCliUpdateCheck(root = process.cwd(), script = CLI_UPDATE_SCRIPT, options?: CliUpdateOptions): void {
  if (process.platform !== 'win32' || running || process.env.NODE_TEST_CONTEXT || process.env.MIRA_DISABLE_CLI_UPDATE_CHECK === '1') return;
  const file = join(root, script);
  if (!existsSync(file)) return;
  running = true;
  try {
    const child = spawn('powershell.exe', buildCliUpdateArgs(file, options), {
      cwd: root,
      windowsHide: true,
      stdio: 'ignore',
      detached: true,
    });
    child.on('error', () => { running = false; });
    child.on('exit', () => { running = false; });
    child.unref();
  } catch {
    running = false;
  }
}
