// Current session only; aggregate-only report. Never rewrite a live JSONL file.
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPiSDK } from '../../src/pi/pi-sdk.mjs';
import { prepareSourceCompaction } from '../../src/pi/pi-source-compaction.mjs';
import { savedContextEvidence } from '../../src/pi/pi-context-status.mjs';
import { workingState, projectContextWithNote } from '../../src/pi/pi-working-state.mjs';
import { sourceIndex, projectContext } from '../../src/pi/pi-context.mjs';
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const canonical = (path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
try {
  const file = process.env.PI_SESSION_FILE;
  if (!file || process.argv.length !== 2 || (await stat(file)).size > 64 * 1024 * 1024) throw new Error('scope');
  const text = await readFile(file, 'utf8');
  const entries = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const header = entries.shift();
  if (header?.type !== 'session' || canonical(header.cwd) !== canonical(root)) throw new Error('scope');
  const { sdk } = await loadPiSDK();
  const manager = sdk.SessionManager.inMemory(root, { id: header.id }, entries);
  const original = manager.buildSessionContext().messages;
  const indexStart = performance.now();
  const index = sourceIndex(manager.getSessionId(), manager.getBranch());
  const indexMs = Math.round(performance.now() - indexStart);
  const baseline = projectContext(original, index);
  const start = performance.now();
  const projection = projectContextWithNote(original, manager.getSessionId(), manager.getBranch(), index);
  const projectionMs = Math.round(performance.now() - start);
  const state = workingState(manager.getSessionId(), manager.getBranch(), index);
  const legacy = manager.getBranch().findLast((e) => e.type === 'compaction');
  const workState = { status: state.status, originalUserInputs: state.originalUserInputs,
    latestSavedSummaryBytes: Buffer.byteLength(legacy?.summary ?? ''), cardSource: 'saved-session-only-no-invented-live-card' };
  const sourceStart = performance.now();
  const { summary: _summary, details: _details, ...sourceCompaction } = prepareSourceCompaction(manager.getSessionId(), manager.getBranch());
  const report = { kind: 'current-pi-context-dry-run', workState, sourceCompaction, ...projection.stats, projectionMs,
    baselineProjectionBytes: baseline.stats.afterBytes,
    checkpointIncrementalSavedBytes: baseline.stats.afterBytes - projection.stats.afterBytes,
    measuredSurface: 'message-projection-not-entire-provider-prompt',
    sourcePreparationMs: Math.round(performance.now() - sourceStart),
    savedRuntimeEvidence: savedContextEvidence(manager.getSessionId(), manager.getBranch()),
    indexMs, indexedSources: index.sources.size, indexedTextBytes: index.bytes, originalSessionModified: false,
    branchBasis: 'last-persisted-leaf-not-live-ui', liveExtensionStatus: 'not-observed-by-file-audit', providerTokensMeasured: false, contentPrinted: false };
  await mkdir(resolve(root, '.runtime'), { recursive: true });
  await writeFile(resolve(root, '.runtime/pi-context-projection-audit.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch { console.log(JSON.stringify({ kind: 'unavailable', reason: 'current-pi-context-audit-unavailable', extraInferenceCalls: 0 })); process.exitCode = 1; }
