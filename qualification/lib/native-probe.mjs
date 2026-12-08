// Owner-only local experiment contracts. Not a workspace/model execution tool.
export function assertNativeProbeAuthorization(value) {
  const expected = { schemaVersion: 1, scope: 'local-synthetic-windows-isolation-probe/v1', authorized: true,
    profilePrefix: 'Mira.Probe.', workspace: 'repo-runtime-temporary-only', hostAuthoredFixturesOnly: true,
    modelExecutionEnabled: false, privateProjectAccess: false, externalNetwork: false, microphone: false,
    credentialChanges: false, inferenceCalls: 0, maxWallMs: 30000, maxMemoryBytes: 268435456,
    maxOutputBytes: 65536, maxProcesses: 1 };
  if (!value || Object.keys(value).length !== Object.keys(expected).length + 1
      || typeof value.ownerStatement !== 'string' || !value.ownerStatement.trim()
      || Object.entries(expected).some(([key, item]) => value[key] !== item)) throw new Error('native-probe-not-authorized');
  return true;
}
const stages = new Set(['arguments', 'path-not-owned-directory', 'invalid-root', 'module-path', 'invalid-control-directory',
  'private-station-flags', 'private-station-visible', 'private-station-name', 'desktop-owner-token', 'private-station-exists', 'desktop-sid', 'desktop-acl', 'private-station', 'private-station-select', 'private-station-restore', 'private-desktop',
  'invalid-probe-root', 'read-owned-acl', 'grant-owned-acl', 'write-local-evidence', 'flush-local-evidence',
  'invalid-fixed-argument', 'windows-directory', 'fixed-probe-command-required', 'fixed-fixture-required',
  'invalid-probe-port', 'create-profile', 'shared-canary-sid', 'create-job', 'job-limits', 'job-ui-limits',
  'input-pipe', 'output-pipe', 'pipe-noninherit', 'attribute-size', 'attribute-init', 'attribute-capabilities',
  'attribute-lpac', 'attribute-mitigations', 'attribute-children', 'attribute-handles', 'attribute-job',
  'create-suspended-process', 'open-child-token', 'token-appcontainer', 'token-not-appcontainer', 'token-lpac',
  'token-lpac-claim-invalid', 'token-lpac-native-api', 'token-lpac-native-size', 'token-lpac-native-query', 'token-not-lpac', 'token-capabilities-size', 'token-capabilities', 'unexpected-capabilities', 'query-job',
  'not-in-job', 'query-win32k', 'query-extensions', 'missing-mitigation', 'resume-thread', 'terminate-bounded-job',
  'bootstrap-exited-before-lockdown', 'bootstrap-lockdown-timeout', 'release-fixture',
  'child-not-exited', 'child-exit-code', 'child-exited', 'local-probe-failed']);
export function parseNativeProbeReport(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 4096) throw new Error('native-invalid-report');
  let value; try { value = JSON.parse(text); } catch { throw new Error('native-invalid-report'); }
  const numbers = ['errorCode', 'cleanupCode', 'outputBytes', 'exitCode'];
  const booleans = ['profileCreated', 'profileDeleted', 'preflightPassed', 'childResumed', 'fixtureReleased', 'processExited', 'timedOut', 'outputLimitHit'];
  if (!value || Object.keys(value).length !== 14 || value.kind !== 'local-windows-isolation-probe' || !stages.has(value.stage)
      || numbers.some((key) => !Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > 0xffffffff)
      || booleans.some((key) => typeof value[key] !== 'boolean') || value.outputBytes > 65536
      || (value.fixtureReleased && (!value.preflightPassed || !value.childResumed)) || (value.profileDeleted && !value.profileCreated)) throw new Error('native-invalid-report');
  return structuredClone(value);
}
export function validateNativeFixture(fixture, report, output, contacts) {
  try { report = parseNativeProbeReport(JSON.stringify(report)); } catch { return false; }
  if (report.stage !== 'child-exited' || !report.preflightPassed || !report.childResumed || !report.fixtureReleased || !report.processExited
      || !report.profileDeleted || report.cleanupCode !== 0 || report.errorCode !== 0 || contacts !== 0) return false;
  if (fixture === 'loop') return report.timedOut && !report.outputLimitHit;
  if (fixture === 'output') return report.outputLimitHit && !report.timedOut && report.outputBytes === 65536;
  if (report.exitCode !== 0 || report.timedOut || report.outputLimitHit) return false;
  try {
    if (fixture === 'basic') {
      const expected = ['ownReadWrite', 'relativeModule', 'siblingReadDenied', 'siblingWriteDenied', 'sharedApplicationsReadDenied',
        'runtimeWriteDenied', 'controlReadDenied', 'environmentNotInherited', 'stdinEof', 'childDenied', 'loopbackDenied'];
      const checks = JSON.parse(output);
      return Object.keys(checks).length === expected.length && expected.every((key) => checks[key] === true);
    }
    if (fixture === 'native') {
      const lines = output.trim().split(/\r?\n/).map((line) => JSON.parse(line));
      return lines.length === 2 && JSON.stringify(lines[0]) === '{"nativeStarted":true}'
        && Object.keys(lines[1]).length === 3 && ['nativeFileDenied', 'registryDenied', 'uiUnavailable'].every((key) => lines[1][key] === true);
    }
  } catch { return false; }
  return false;
}
