export const CLAUDE_ADVISOR_MODEL = 'claude-opus-5-5';
// Exact native profiles. Owner authorized Fable 5.2 research discussion 2026-11-11;
// the historical 5.1 hold is separate and remains unchanged.
export const CLAUDE_ADVISOR_PROFILES = Object.freeze({
  'claude-opus-5-5': Object.freeze({thinking:'xhigh',enabled:true}),
  'claude-sonnet-5-5': Object.freeze({thinking:'high',enabled:true}),
  'claude-haiku-5-5': Object.freeze({thinking:'medium',enabled:true}),
  'claude-fable-5-2': Object.freeze({thinking:'high',enabled:true}),
  'claude-fable-5-1': Object.freeze({thinking:'high',enabled:false})
});
export function claudeAdvisorProfile(model=CLAUDE_ADVISOR_MODEL) {
  if(typeof model!=='string'||!Object.hasOwn(CLAUDE_ADVISOR_PROFILES,model))throw Error('invalid-advisor-model');
  return CLAUDE_ADVISOR_PROFILES[model];
}

const MODEL_KEY_REGEX = /^[a-z0-9][a-z0-9.-]{0,159}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlainObject(val) {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function parseUsage(raw) {
  if (!isPlainObject(raw)) return null;
  const {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite
  } = raw;

  if (
    !Number.isSafeInteger(input) || input < 0 ||
    !Number.isSafeInteger(output) || output < 0 ||
    !Number.isSafeInteger(cacheRead) || cacheRead < 0 ||
    !Number.isSafeInteger(cacheWrite) || cacheWrite < 0
  ) {
    return null;
  }

  const totalTokens = input + output + cacheRead + cacheWrite;
  if (!Number.isSafeInteger(totalTokens)) return null;

  return { input, output, cacheRead, cacheWrite, totalTokens };
}

const retained=(value,limit=65536)=>{
  if(typeof value!=='string')return '';
  const bytes=Buffer.from(value.slice(0,limit+1),'utf8');let end=Math.min(bytes.length,limit);
  while(end>0&&(bytes[end]&0xc0)===0x80)end--;
  return bytes.subarray(0,end).toString('utf8');
};

/** Raw evidence capture is independent of terminal-envelope validation. */
export function captureClaudeAdvisorOutput(stdout,stderr='') {
  const stdoutBytes=typeof stdout==='string'?Buffer.byteLength(stdout):0;
  const stderrBytes=typeof stderr==='string'?Buffer.byteLength(stderr):0;
  return {stdout:retained(stdout),stderr:retained(stderr),outputCapture:{retainedByteLimitPerStream:65536,
    stdoutBytes,stderrBytes,stdoutTruncated:stdoutBytes>65536,stderrTruncated:stderrBytes>65536}};
}

function createFailure(reason, wallMs, exitCode, reportedModel, usage) {
  const result = {
    state: 'unconfirmed',
    reason,
    wallMs,
    stdout: '',
    stderr: '',
    exitCode
  };
  if (reportedModel !== undefined) {
    result.reportedModel = reportedModel;
  }
  if (usage !== null && usage !== undefined) {
    result.usage = usage;
  }
  return result;
}

export function parseClaudeAdvisorResult(stdout, { exitCode = 0, wallMs = 0, stderr='', preserveRaw=false, expectedModel=CLAUDE_ADVISOR_MODEL } = {}) {
  claudeAdvisorProfile(expectedModel);
  const safeWallMs = Number.isSafeInteger(wallMs) && wallMs >= 0 ? wallMs : 0;
  const safeExitCode = Number.isInteger(exitCode) ? exitCode : null;
  const captured=result=>preserveRaw?{...result,...captureClaudeAdvisorOutput(stdout,stderr)}:result;

  if (typeof stdout !== 'string' || Buffer.byteLength(stdout, 'utf8') > 2 * 1024 * 1024) {
    return captured(createFailure('parse_error', safeWallMs, safeExitCode));
  }

  let root = null;
  try {
    root = JSON.parse(stdout);
  } catch {
    return captured(createFailure('parse_error', safeWallMs, safeExitCode));
  }

  if (!isPlainObject(root)) {
    return captured(createFailure('invalid_payload', safeWallMs, safeExitCode));
  }

  let reportedModel;
  if (isPlainObject(root.modelUsage)) {
    const modelKeys = Object.keys(root.modelUsage);
    if (modelKeys.length === 1 && MODEL_KEY_REGEX.test(modelKeys[0])) {
      reportedModel = modelKeys[0];
    }
  }

  const usage = parseUsage(root.usage);
  const reportedModels=isPlainObject(root.modelUsage)?Object.keys(root.modelUsage).filter(k=>MODEL_KEY_REGEX.test(k)).slice(0,16):[];
  // Keep all independently observed failures. A turn limit must not hide a
  // model switch or safety refusal; the original raw receipt remains untouched.
  const validationIssues=[];
  if(root.num_turns!==1)validationIssues.push('turn_limit');
  if(!isPlainObject(root.modelUsage)||Object.keys(root.modelUsage).length!==1||
    reportedModels[0]!==expectedModel||(root.model!==undefined&&root.model!==expectedModel))validationIssues.push('invalid_model');
  if(Number.isSafeInteger(root.safety_stops)&&root.safety_stops>0)validationIssues.push('safety_stop');
  const fail = (reason) => captured({...createFailure(reason, safeWallMs, safeExitCode, reportedModel, usage),
    reportedModels,validationIssues:[...new Set([reason,...validationIssues])],
    ...(Number.isSafeInteger(root.safety_stops)&&root.safety_stops>=0?{safetyStops:root.safety_stops}:{})});

  if (safeExitCode !== 0) {
    return fail('exit_nonzero');
  }

  if (root.is_error !== false) {
    return fail('execution_error');
  }

  if (root.type !== 'result') {
    return fail('invalid_envelope');
  }

  if (root.subtype !== 'success') {
    return fail(root.subtype === 'turn_limit' ? 'turn_limit' : 'invalid_envelope');
  }

  if (root.num_turns !== 1) {
    return fail('turn_limit');
  }

  if (typeof root.result !== 'string' || !root.result.trim()) {
    return fail('empty_result');
  }

  if (typeof root.session_id !== 'string' || !UUID_REGEX.test(root.session_id)) {
    return fail('invalid_session_id');
  }

  if (
    !isPlainObject(root.modelUsage) ||
    Object.keys(root.modelUsage).length !== 1 ||
    Object.keys(root.modelUsage)[0] !== expectedModel
  ) {
    return fail('invalid_model');
  }

  if (root.model !== undefined && root.model !== expectedModel) {
    return fail('invalid_model');
  }

  if (root.permission_denials !== undefined) {
    if (!Array.isArray(root.permission_denials) || root.permission_denials.length !== 0) {
      return fail('permission_denied');
    }
  }

  if (root.safety_stops !== undefined && (!Number.isSafeInteger(root.safety_stops) || root.safety_stops < 0))
    return fail('invalid_envelope');
  if (root.safety_stops > 0) return fail('safety_stop');

  if (!usage || usage.output <= 0) {
    return fail('invalid_usage');
  }

  return captured({
    state: 'completed',
    reportedModel: expectedModel,
    response: root.result,
    usage,
    conversationId: root.session_id,
    numTurns: 1,
    wallMs: safeWallMs,
    stdout: '',
    stderr: '',
    exitCode: safeExitCode
  });
}
