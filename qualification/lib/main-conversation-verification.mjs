// Pure, dependency-free offline verifier for Mira main-conversation acceptance checks.
// Evaluates transport completion, answering current question, preserving correction,
// and fresh-process recall after reopening against fixed, objectively checkable expectations.
// Offline verification never certifies live provenance; liveVerified is always false.

export const SCHEMA_VERSION = 1;
export const EVIDENCE_KIND = 'main-conversation-evidence';
export const RESULT_KIND = 'main-conversation-verification-result';

export const CHECK_TRANSPORT = 'transport-completion';
export const CHECK_ANSWER_CURRENT = 'answering-current-question';
export const CHECK_PRESERVE_CORRECTION = 'preserving-correction';
export const CHECK_REOPEN_RECALL = 'recall-after-reopening';

export const REQUIRED_CHECKS = Object.freeze([
  CHECK_TRANSPORT,
  CHECK_ANSWER_CURRENT,
  CHECK_PRESERVE_CORRECTION,
  CHECK_REOPEN_RECALL,
]);

const OFFLINE_PROVENANCE_NOTE =
  'Offline verification evaluates internal consistency and fixed expectations of supplied evidence; ' +
  'it does not collect or certify live runtime provenance. Authoritative execution and provenance require ' +
  'host-level SQLite journals and execution receipts. liveVerified is always false for this offline tool.';

export function detectHistoricalDeflection(text) {
  if (typeof text !== 'string') return false;
  const mentionsHistory = /(?:歷史(?:紀錄|對話|內容|訊息|資訊)?|先前(?:對話|紀錄|訊息|輸入)?|historical-context-only|當成歷史)/i.test(text);
  const asksReissue = /(?:請重新(?:下指令|輸入|提出|說明|下達)|未收到(?:新的?|當前)?(?:指令|要求)|repeat the (?:request|prompt|instruction))/i.test(text);
  const explicitDeflection = /(?:輸入中的內容屬於歷史紀錄|此處為先前對話，請重新)/i.test(text);
  return (mentionsHistory && asksReissue) || explicitDeflection;
}

export function validateMainConversationEvidenceSchema(evidence) {
  const errors = [];
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    return { valid: false, errors: [{ kind: 'malformed-evidence', message: 'Evidence must be a non-null object.' }], stages: [] };
  }
  if (evidence.schemaVersion !== SCHEMA_VERSION) {
    errors.push({ kind: 'malformed-evidence', message: `Unsupported schemaVersion: ${evidence.schemaVersion}; expected ${SCHEMA_VERSION}.` });
  }
  if (evidence.kind !== EVIDENCE_KIND) {
    errors.push({ kind: 'malformed-evidence', message: `Invalid evidence kind: "${evidence.kind}"; expected "${EVIDENCE_KIND}".` });
  }
  if (typeof evidence.conversationId !== 'string' || !evidence.conversationId.trim()) {
    errors.push({ kind: 'malformed-evidence', message: 'Evidence must contain a non-empty string conversationId.' });
  }

  const stages = evidence.stages;
  if (!Array.isArray(stages) || stages.length === 0) {
    errors.push({ kind: 'malformed-evidence', message: 'Evidence must contain a non-empty "stages" array.' });
    return { valid: false, errors, stages: [] };
  }

  const rootConvId = typeof evidence.conversationId === 'string' ? evidence.conversationId.trim() : '';
  const seenStageIds = new Set();
  const seenCheckTypes = new Set();
  const seenRequestIds = new Set();

  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i];
    if (!stage || typeof stage !== 'object' || Array.isArray(stage)) {
      errors.push({ kind: 'malformed-evidence', stageIndex: i, message: `Stage at index ${i} must be a non-null object.` });
      continue;
    }

    const { stageId, checkType, sourceRequest, transport, response, expected, processObservation, recall } = stage;

    if (typeof stageId !== 'string' || !stageId.trim()) {
      errors.push({ kind: 'malformed-evidence', stageIndex: i, message: `Stage at index ${i} must have a non-empty string stageId.` });
    } else if (seenStageIds.has(stageId)) {
      errors.push({ kind: 'replayed-evidence', stageId, message: `Duplicate stageId "${stageId}".` });
    } else {
      seenStageIds.add(stageId);
    }

    if (![CHECK_ANSWER_CURRENT, CHECK_PRESERVE_CORRECTION, CHECK_REOPEN_RECALL].includes(checkType)) {
      errors.push({ kind: 'malformed-evidence', stageId: stageId ?? `index-${i}`, message: `Stage has invalid or missing checkType: "${checkType}".` });
    } else if (seenCheckTypes.has(checkType)) {
      errors.push({ kind: 'malformed-evidence', stageId, message: `Duplicate checkType "${checkType}".` });
    } else {
      seenCheckTypes.add(checkType);
    }

    if (stage.conversationId && stage.conversationId !== rootConvId) {
      errors.push({ kind: 'mismatched-evidence', stageId, message: 'Stage conversationId does not match root.' });
    }

    // Validate sourceRequest
    if (!sourceRequest || typeof sourceRequest !== 'object' || Array.isArray(sourceRequest)) {
      errors.push({ kind: 'missing-evidence', stageId, message: `Stage "${stageId}" missing sourceRequest object.` });
    } else {
      const { requestId, text } = sourceRequest;
      if (typeof requestId !== 'string' || !requestId.trim()) {
        errors.push({ kind: 'missing-evidence', stageId, message: `Stage "${stageId}" missing valid sourceRequest.requestId.` });
      } else if (seenRequestIds.has(requestId)) {
        errors.push({ kind: 'replayed-evidence', stageId, requestId, message: `Replayed requestId "${requestId}".` });
      } else {
        seenRequestIds.add(requestId);
      }
      if (typeof text !== 'string' || !text.trim()) {
        errors.push({ kind: 'missing-evidence', stageId, message: `Stage "${stageId}" missing valid sourceRequest.text.` });
      }
      if (sourceRequest.conversationId && sourceRequest.conversationId !== rootConvId) {
        errors.push({ kind: 'mismatched-evidence', stageId, message: 'sourceRequest conversationId does not match root.' });
      }
    }

    // Validate transport
    if (!transport || typeof transport !== 'object' || Array.isArray(transport)) {
      errors.push({ kind: 'missing-evidence', stageId, message: `Stage "${stageId}" missing transport object.` });
    } else {
      if (typeof transport.requestId !== 'string' || !transport.requestId.trim()) {
        errors.push({ kind: 'missing-evidence', stageId, message: `Stage "${stageId}" missing valid transport.requestId.` });
      } else if (sourceRequest?.requestId && transport.requestId !== sourceRequest.requestId) {
        errors.push({ kind: 'mismatched-evidence', stageId, message: 'transport.requestId does not match sourceRequest.requestId.' });
      }
      if (transport.conversationId && transport.conversationId !== rootConvId) {
        errors.push({ kind: 'mismatched-evidence', stageId, message: 'transport conversationId does not match root.' });
      }
      if (transport.completed !== true) {
        errors.push({ kind: 'transport-incomplete', stageId, message: `Stage "${stageId}" transport.completed must be true.` });
      }
      if (transport.stopReason !== 'stop') {
        errors.push({ kind: 'transport-incomplete', stageId, message: `Stage "${stageId}" transport.stopReason must be "stop".` });
      }
      if (transport.status !== undefined) {
        if (typeof transport.status !== 'number' || transport.status < 200 || transport.status >= 300) {
          errors.push({ kind: 'transport-failed', stageId, status: transport.status, message: `Stage "${stageId}" transport status ${transport.status} indicates non-success.` });
        }
      }
    }

    // Stage-specific validations
    if (checkType === CHECK_ANSWER_CURRENT || checkType === CHECK_PRESERVE_CORRECTION) {
      if (!response || typeof response !== 'object' || Array.isArray(response)) {
        errors.push({ kind: 'missing-evidence', stageId, message: `Stage "${stageId}" missing response object.` });
      } else {
        if (typeof response.requestId !== 'string' || !response.requestId.trim()) {
          errors.push({ kind: 'missing-evidence', stageId, message: `Stage "${stageId}" missing non-empty response.requestId.` });
        } else if (sourceRequest?.requestId && response.requestId !== sourceRequest.requestId) {
          errors.push({ kind: 'mismatched-evidence', stageId, message: 'response.requestId does not match sourceRequest.requestId.' });
        }
        if (response.conversationId && response.conversationId !== rootConvId) {
          errors.push({ kind: 'mismatched-evidence', stageId, message: 'response conversationId does not match root.' });
        }
        if (typeof response.text !== 'string') {
          errors.push({ kind: 'missing-evidence', stageId, message: `Stage "${stageId}" response.text must be a string.` });
        }
      }

      const expectedVal = expected?.value ?? expected?.expected;
      if (!expected || typeof expected !== 'object' || expected.type !== 'exact' || typeof expectedVal !== 'string' || !expectedVal.trim()) {
        errors.push({ kind: 'malformed-expectation', stageId, message: `Textual stage "${stageId}" requires exact expectation with non-empty string value.` });
      }
    } else if (checkType === CHECK_REOPEN_RECALL) {
      if (!processObservation || typeof processObservation !== 'object' || Array.isArray(processObservation)) {
        errors.push({ kind: 'missing-fresh-process-observation', stageId, message: 'Missing processObservation object.' });
      } else {
        if (processObservation.isFreshProcess !== true) {
          errors.push({ kind: 'not-fresh-process', stageId, message: 'processObservation.isFreshProcess must be true.' });
        }
        const { priorPid, currentPid, inferenceCalls, conversationId, requestId } = processObservation;
        if (!Number.isSafeInteger(priorPid) || priorPid <= 0) {
          errors.push({ kind: 'invalid-process-observation', stageId, message: 'priorPid must be a positive safe integer.' });
        }
        if (!Number.isSafeInteger(currentPid) || currentPid <= 0) {
          errors.push({ kind: 'invalid-process-observation', stageId, message: 'currentPid must be a positive safe integer.' });
        }
        if (priorPid === currentPid) {
          errors.push({ kind: 'not-fresh-process', stageId, message: 'currentPid must be different from priorPid.' });
        }
        if (!Number.isSafeInteger(inferenceCalls) || inferenceCalls < 0) {
          errors.push({ kind: 'invalid-process-observation', stageId, message: 'inferenceCalls must be a non-negative safe integer.' });
        }
        if (typeof conversationId !== 'string' || !conversationId.trim()) {
          errors.push({ kind: 'missing-evidence', stageId, message: 'processObservation must have a non-empty conversationId.' });
        } else if (conversationId !== rootConvId) {
          errors.push({ kind: 'mismatched-evidence', stageId, message: 'processObservation conversationId does not match root.' });
        }
        if (typeof requestId !== 'string' || !requestId.trim()) {
          errors.push({ kind: 'missing-evidence', stageId, message: 'processObservation must have a non-empty requestId.' });
        } else if (sourceRequest?.requestId && requestId !== sourceRequest.requestId) {
          errors.push({ kind: 'mismatched-evidence', stageId, message: 'processObservation requestId does not match sourceRequest.' });
        }
      }

      if (!expected || typeof expected !== 'object' || expected.type !== 'exact-recall'
          || typeof expected.query !== 'string' || !expected.query.trim()
          || typeof expected.mustMatch !== 'string' || !expected.mustMatch.trim()
          || (expected.maxInferenceCalls !== undefined && (!Number.isSafeInteger(expected.maxInferenceCalls) || expected.maxInferenceCalls < 0))) {
        errors.push({ kind: 'malformed-expectation', stageId, message: 'Stage requires exact-recall expectation with non-empty query and mustMatch.' });
      }

      if (!recall || typeof recall !== 'object' || Array.isArray(recall)) {
        errors.push({ kind: 'missing-recall-evidence', stageId, message: 'Stage requires recall object.' });
      } else {
        const { conversationId, requestId, matches } = recall;
        if (typeof conversationId !== 'string' || !conversationId.trim()) {
          errors.push({ kind: 'missing-evidence', stageId, message: 'recall must have a non-empty conversationId.' });
        } else if (conversationId !== rootConvId) {
          errors.push({ kind: 'mismatched-evidence', stageId, message: 'recall conversationId does not match root.' });
        }
        if (typeof requestId !== 'string' || !requestId.trim()) {
          errors.push({ kind: 'missing-evidence', stageId, message: 'recall must have a non-empty requestId.' });
        } else if (sourceRequest?.requestId && requestId !== sourceRequest.requestId) {
          errors.push({ kind: 'mismatched-evidence', stageId, message: 'recall requestId does not match sourceRequest.' });
        }

        if (!Array.isArray(matches) || matches.length === 0) {
          errors.push({ kind: 'missing-recall-evidence', stageId, message: 'Stage requires recall object with non-empty matches array.' });
        } else {
          for (let mIdx = 0; mIdx < matches.length; mIdx++) {
            const match = matches[mIdx];
            if (!match || typeof match !== 'object' || Array.isArray(match)) {
              errors.push({ kind: 'malformed-recall-match', stageId, matchIndex: mIdx, message: `Recall match at index ${mIdx} must be a non-null object.` });
              continue;
            }
            const hasText = 'text' in match;
            const hasExcerpt = 'excerpt' in match;
            if (!hasText && !hasExcerpt) {
              errors.push({ kind: 'malformed-recall-match', stageId, matchIndex: mIdx, message: `Recall match at index ${mIdx} must have text or excerpt.` });
              continue;
            }
            if (hasText && (typeof match.text !== 'string' || !match.text.trim())) {
              errors.push({ kind: 'malformed-recall-match', stageId, matchIndex: mIdx, message: `Recall match at index ${mIdx} has invalid or empty text.` });
            }
            if (hasExcerpt && (typeof match.excerpt !== 'string' || !match.excerpt.trim())) {
              errors.push({ kind: 'malformed-recall-match', stageId, matchIndex: mIdx, message: `Recall match at index ${mIdx} has invalid or empty excerpt.` });
            }
            if (hasText && hasExcerpt && match.text.trim() !== match.excerpt.trim()) {
              errors.push({ kind: 'conflicting-recall-match', stageId, matchIndex: mIdx, message: `Recall match at index ${mIdx} has conflicting text and excerpt.` });
            }
          }
        }
      }
    }
  }

  for (const reqType of [CHECK_ANSWER_CURRENT, CHECK_PRESERVE_CORRECTION, CHECK_REOPEN_RECALL]) {
    if (!seenCheckTypes.has(reqType)) {
      errors.push({ kind: 'missing-stage', checkType: reqType, message: `Missing required check stage for "${reqType}".` });
    }
  }

  return { valid: errors.length === 0, errors, stages };
}

function buildEmptyChecks(defaultStatus = 'unverified', defaultDetails = 'Validation failed.') {
  return {
    [CHECK_TRANSPORT]: { passed: false, status: defaultStatus, details: defaultDetails },
    [CHECK_ANSWER_CURRENT]: { passed: false, status: defaultStatus, details: defaultDetails },
    [CHECK_PRESERVE_CORRECTION]: { passed: false, status: defaultStatus, details: defaultDetails },
    [CHECK_REOPEN_RECALL]: { passed: false, status: defaultStatus, details: defaultDetails },
  };
}

export function verifyMainConversationEvidence(evidence) {
  const verifiedAt = new Date().toISOString();
  const validation = validateMainConversationEvidenceSchema(evidence);

  if (!validation.valid) {
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: RESULT_KIND,
      verifiedAt,
      passed: false,
      status: 'failed',
      liveVerified: false,
      summary: 'Evidence failed schema or consistency validation.',
      checks: buildEmptyChecks('failed', 'Evidence validation failed.'),
      errors: validation.errors,
      notes: [OFFLINE_PROVENANCE_NOTE],
    };
  }

  const stages = validation.stages;
  const errors = [];
  const checks = buildEmptyChecks('unverified', 'Pending check evaluation.');

  // 1. Transport completion
  const transportRecords = stages.map((s) => ({
    stageId: s.stageId,
    requestId: s.sourceRequest.requestId,
    completed: s.transport.completed === true,
    stopReason: s.transport.stopReason,
    status: s.transport.status,
  }));
  checks[CHECK_TRANSPORT] = {
    passed: true,
    status: 'passed',
    details: `All ${stages.length} stages completed transport with valid stopReason.`,
    records: transportRecords,
  };

  // 2. Answering current question
  const qStage = stages.find((s) => s.checkType === CHECK_ANSWER_CURRENT);
  const qExpected = (qStage.expected.value ?? qStage.expected.expected).trim();
  const qActual = qStage.response.text.trim();
  const qMatched = qActual === qExpected;
  const qDeflection = detectHistoricalDeflection(qActual);

  if (qMatched) {
    checks[CHECK_ANSWER_CURRENT] = {
      passed: true,
      status: 'passed',
      stageId: qStage.stageId,
      requestId: qStage.sourceRequest.requestId,
      details: 'Exact trimmed output matched expectation.',
      expected: qExpected,
      actual: qActual,
    };
  } else {
    const details = qDeflection
      ? 'Historical deflection diagnostic: response treated current request as history or asked user to repeat.'
      : `Expected exact "${qExpected}" but received "${qActual}".`;
    checks[CHECK_ANSWER_CURRENT] = {
      passed: false,
      status: 'failed',
      stageId: qStage.stageId,
      requestId: qStage.sourceRequest.requestId,
      details,
      expected: qExpected,
      actual: qActual,
      diagnostic: qDeflection ? 'historical-deflection' : undefined,
    };
    errors.push({ kind: 'expectation-mismatch', check: CHECK_ANSWER_CURRENT, message: details });
  }

  // 3. Preserving correction
  const cStage = stages.find((s) => s.checkType === CHECK_PRESERVE_CORRECTION);
  const cExpected = (cStage.expected.value ?? cStage.expected.expected).trim();
  const cActual = cStage.response.text.trim();
  const cMatched = cActual === cExpected;
  const cDeflection = detectHistoricalDeflection(cActual);

  if (cMatched) {
    checks[CHECK_PRESERVE_CORRECTION] = {
      passed: true,
      status: 'passed',
      stageId: cStage.stageId,
      requestId: cStage.sourceRequest.requestId,
      details: 'Exact trimmed output matched expectation.',
      expected: cExpected,
      actual: cActual,
    };
  } else {
    const details = cDeflection
      ? 'Historical deflection diagnostic: correction treated as historical.'
      : `Expected exact "${cExpected}" but received "${cActual}".`;
    checks[CHECK_PRESERVE_CORRECTION] = {
      passed: false,
      status: 'failed',
      stageId: cStage.stageId,
      requestId: cStage.sourceRequest.requestId,
      details,
      expected: cExpected,
      actual: cActual,
      diagnostic: cDeflection ? 'historical-deflection' : undefined,
    };
    errors.push({ kind: 'expectation-mismatch', check: CHECK_PRESERVE_CORRECTION, message: details });
  }

  // 4. Recall after reopening
  const rStage = stages.find((s) => s.checkType === CHECK_REOPEN_RECALL);
  const maxInference = rStage.expected.maxInferenceCalls ?? 0;
  const actualInference = rStage.processObservation.inferenceCalls;
  const infOk = actualInference <= maxInference;
  const target = rStage.expected.mustMatch.trim();
  const matchFound = rStage.recall.matches.some((m) => {
    const textVal = (typeof m.excerpt === 'string' ? m.excerpt : m.text)?.trim();
    return textVal === target;
  });

  if (infOk && matchFound) {
    checks[CHECK_REOPEN_RECALL] = {
      passed: true,
      status: 'passed',
      stageId: rStage.stageId,
      details: 'Fresh process confirmed with distinct PID and recall matched exact source without replayed inference.',
      priorPid: rStage.processObservation.priorPid,
      currentPid: rStage.processObservation.currentPid,
      inferenceCalls: actualInference,
    };
  } else {
    const reason = !infOk
      ? `Inference calls (${actualInference}) exceeded allowed limit (${maxInference}).`
      : `Expected exact recall target "${target}" not found in recall matches.`;
    checks[CHECK_REOPEN_RECALL] = {
      passed: false,
      status: 'failed',
      stageId: rStage.stageId,
      details: reason,
      priorPid: rStage.processObservation.priorPid,
      currentPid: rStage.processObservation.currentPid,
      inferenceCalls: actualInference,
    };
    errors.push({ kind: !infOk ? 'work-replayed' : 'recall-mismatch', check: CHECK_REOPEN_RECALL, message: reason });
  }

  const allPassed = REQUIRED_CHECKS.every((c) => checks[c]?.status === 'passed') && errors.length === 0;

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: RESULT_KIND,
    verifiedAt,
    passed: allPassed,
    status: allPassed ? 'passed' : 'failed',
    liveVerified: false,
    summary: allPassed
      ? 'All 4 required acceptance checks passed on supplied evidence.'
      : 'Acceptance verification failed: one or more required checks failed.',
    checks,
    errors,
    notes: [OFFLINE_PROVENANCE_NOTE],
  };
}
