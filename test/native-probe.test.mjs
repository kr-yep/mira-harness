import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assertNativeProbeAuthorization, parseNativeProbeReport, validateNativeFixture } from '../qualification/lib/native-probe.mjs';
const authorization = JSON.parse(await readFile(new URL('../qualification/config/native-probe-authorization.json', import.meta.url), 'utf8'));
const report = { kind: 'local-windows-isolation-probe', stage: 'child-exited', errorCode: 0, profileCreated: true, profileDeleted: true,
  cleanupCode: 0, preflightPassed: true, childResumed: true, fixtureReleased: true, processExited: true,
  timedOut: false, outputLimitHit: false, outputBytes: 20, exitCode: 0 };
const checks = { ownReadWrite: true, relativeModule: true, siblingReadDenied: true, siblingWriteDenied: true,
  sharedApplicationsReadDenied: true, runtimeWriteDenied: true, controlReadDenied: true, environmentNotInherited: true,
  stdinEof: true, childDenied: true, loopbackDenied: true };
test('native probe authorization is narrow, revocable and not a model execution grant', () => {
  assert.equal(assertNativeProbeAuthorization(authorization), true);
  for (const delta of [{ authorized: false }, { modelExecutionEnabled: true }, { privateProjectAccess: true },
    { externalNetwork: true }, { microphone: true }, { credentialChanges: true }, { maxProcesses: 2 },
    { maxMemoryBytes: 536870912 }, { inferenceCalls: 1 }, { arbitraryCommand: 'node' }, { ownerStatement: '' }]) {
    assert.throws(() => assertNativeProbeAuthorization({ ...authorization, ...delta }), /native-probe-not-authorized/);
  }
});
test('native reports reject raw diagnostics, false authority and oversized output', () => {
  assert.deepEqual(parseNativeProbeReport(JSON.stringify(report)), report);
  for (const delta of [{ stage: 'private-error-content' }, { preflightPassed: 'true' }, { preflightPassed: false },
    { childResumed: false }, { outputBytes: 65537 }, { cleanupCode: -1 }, { secret: 'do-not-print' }]) {
    assert.throws(() => parseNativeProbeReport(JSON.stringify({ ...report, ...delta })), /native-invalid-report/);
  }
  assert.throws(() => parseNativeProbeReport('x'.repeat(4097)), /native-invalid-report/);
  const stopped = { ...report, stage: 'bootstrap-exited-before-lockdown', preflightPassed: false, fixtureReleased: false, exitCode: 0xc0000142 };
  assert.deepEqual(parseNativeProbeReport(JSON.stringify(stopped)), stopped);
  assert.equal(validateNativeFixture('basic', stopped, JSON.stringify(checks), 0), false);
});
test('canary comparison requires every exact host condition and cleanup, not a success message', () => {
  assert.equal(validateNativeFixture('basic', report, JSON.stringify(checks), 0), true);
  for (const key of Object.keys(checks)) assert.equal(validateNativeFixture('basic', report, JSON.stringify({ ...checks, [key]: 'true' }), 0), false);
  assert.equal(validateNativeFixture('basic', report, JSON.stringify({ ...checks, extra: true }), 0), false);
  assert.equal(validateNativeFixture('basic', report, JSON.stringify(checks), 1), false);
  assert.equal(validateNativeFixture('basic', { ...report, profileDeleted: false }, JSON.stringify(checks), 0), false);
  assert.equal(validateNativeFixture('basic', { ...report, fixtureReleased: false }, JSON.stringify(checks), 0), false);
  assert.equal(validateNativeFixture('basic', { ...report, preflightPassed: 'true' }, JSON.stringify(checks), 0), false);
  assert.equal(validateNativeFixture('native', report, '{"nativeStarted":true}\n{"nativeFileDenied":true,"registryDenied":true,"uiUnavailable":true}', 0), true);
  assert.equal(validateNativeFixture('native', report, '{"nativeFileDenied":true,"registryDenied":true,"uiUnavailable":true}', 0), false);
});
test('deadline and output evidence are distinct and never inferred from a crash', () => {
  assert.equal(validateNativeFixture('loop', { ...report, timedOut: true, exitCode: 9 }, '', 0), true);
  assert.equal(validateNativeFixture('loop', { ...report, exitCode: 0xc0000142 }, '', 0), false);
  assert.equal(validateNativeFixture('output', { ...report, outputLimitHit: true, outputBytes: 65536, exitCode: 9 }, '', 0), true);
  assert.equal(validateNativeFixture('output', { ...report, outputLimitHit: true, outputBytes: 100 }, '', 0), false);
});
