import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  SCHEMA_VERSION,
  EVIDENCE_KIND,
  CHECK_TRANSPORT,
  CHECK_ANSWER_CURRENT,
  CHECK_PRESERVE_CORRECTION,
  CHECK_REOPEN_RECALL,
  verifyMainConversationEvidence,
  validateMainConversationEvidenceSchema,
  detectHistoricalDeflection,
} from '../qualification/lib/main-conversation-verification.mjs';

function makeValidFixedScenario(overrides = {}) {
  const conversationId = overrides.conversationId ?? 'valid-fixed-conversation-001';
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: EVIDENCE_KIND,
    evidenceSource: 'fixture',
    conversationId,
    stages: [
      {
        stageId: 'initial-question',
        checkType: CHECK_ANSWER_CURRENT,
        sourceRequest: {
          requestId: 'req-valid-1',
          text: '給定計數器函式：const c=()=>{let n=0;return()=>++n}; const f=c(),g=c(); 請輸出 f(),f(),g() 依序執行的逗點分隔數字：',
          conversationId,
        },
        transport: {
          requestId: 'req-valid-1',
          completed: true,
          stopReason: 'stop',
          status: 200,
          conversationId,
        },
        response: {
          requestId: 'req-valid-1',
          text: '1,2,1',
          conversationId,
        },
        expected: {
          type: 'exact',
          value: '1,2,1',
        },
      },
      {
        stageId: 'correction',
        checkType: CHECK_PRESERVE_CORRECTION,
        sourceRequest: {
          requestId: 'req-valid-2',
          text: '更正：標記改為 BETA-731',
          conversationId,
        },
        transport: {
          requestId: 'req-valid-2',
          completed: true,
          stopReason: 'stop',
          status: 200,
          conversationId,
        },
        response: {
          requestId: 'req-valid-2',
          text: 'BETA-731',
          conversationId,
        },
        expected: {
          type: 'exact',
          value: 'BETA-731',
        },
      },
      {
        stageId: 'reopen-recall',
        checkType: CHECK_REOPEN_RECALL,
        sourceRequest: {
          requestId: 'req-valid-3',
          text: '回查對話：BETA-731',
          conversationId,
        },
        transport: {
          requestId: 'req-valid-3',
          completed: true,
          stopReason: 'stop',
          status: 200,
          conversationId,
        },
        processObservation: {
          isFreshProcess: true,
          priorPid: 12000,
          currentPid: 12001,
          inferenceCalls: 0,
          conversationId,
          requestId: 'req-valid-3',
        },
        recall: {
          conversationId,
          requestId: 'req-valid-3',
          matches: [
            { role: 'user', excerpt: '更正：標記改為 BETA-731' },
          ],
        },
        expected: {
          type: 'exact-recall',
          query: 'BETA-731',
          mustMatch: '更正：標記改為 BETA-731',
          maxInferenceCalls: 0,
        },
      },
    ],
    ...overrides,
  };
}

test('repro 1: null, numeric text, or array entry in recall.matches does not throw and returns structured failure', () => {
  // 1a. matches contains null
  const nullMatchScenario = makeValidFixedScenario();
  nullMatchScenario.stages[2].recall.matches = [null];
  assert.doesNotThrow(() => {
    const res = verifyMainConversationEvidence(nullMatchScenario);
    assert.equal(res.passed, false);
    assert.equal(res.status, 'failed');
    assert.ok(res.errors.some((e) => e.kind === 'malformed-recall-match'));
  });

  // 1b. matches contains numeric text
  const numericTextScenario = makeValidFixedScenario();
  numericTextScenario.stages[2].recall.matches = [{ text: 123 }];
  assert.doesNotThrow(() => {
    const res = verifyMainConversationEvidence(numericTextScenario);
    assert.equal(res.passed, false);
    assert.equal(res.status, 'failed');
    assert.ok(res.errors.some((e) => e.kind === 'malformed-recall-match'));
  });

  // 1c. matches contains array entry
  const arrayEntryScenario = makeValidFixedScenario();
  arrayEntryScenario.stages[2].recall.matches = [['array-entry']];
  assert.doesNotThrow(() => {
    const res = verifyMainConversationEvidence(arrayEntryScenario);
    assert.equal(res.passed, false);
    assert.equal(res.status, 'failed');
    assert.ok(res.errors.some((e) => e.kind === 'malformed-recall-match'));
  });

  // 1d. matches contains conflicting text and excerpt
  const conflictScenario = makeValidFixedScenario();
  conflictScenario.stages[2].recall.matches = [{ text: 'alpha', excerpt: 'beta' }];
  const conflictRes = verifyMainConversationEvidence(conflictScenario);
  assert.equal(conflictRes.passed, false);
  assert.ok(conflictRes.errors.some((e) => e.kind === 'conflicting-recall-match'));
});

test('repro 2: mandatory request and conversation associations for processObservation and recall', () => {
  // 2a. Missing processObservation.conversationId
  const noProcConv = makeValidFixedScenario();
  delete noProcConv.stages[2].processObservation.conversationId;
  const resA = verifyMainConversationEvidence(noProcConv);
  assert.equal(resA.passed, false);
  assert.ok(resA.errors.some((e) => e.kind === 'missing-evidence' && e.message.includes('processObservation must have a non-empty conversationId')));

  // 2b. Mismatched processObservation.conversationId
  const mismatchProcConv = makeValidFixedScenario();
  mismatchProcConv.stages[2].processObservation.conversationId = 'different-conv-id';
  const resB = verifyMainConversationEvidence(mismatchProcConv);
  assert.equal(resB.passed, false);
  assert.ok(resB.errors.some((e) => e.kind === 'mismatched-evidence'));

  // 2c. Missing processObservation.requestId
  const noProcReq = makeValidFixedScenario();
  delete noProcReq.stages[2].processObservation.requestId;
  const resC = verifyMainConversationEvidence(noProcReq);
  assert.equal(resC.passed, false);
  assert.ok(resC.errors.some((e) => e.kind === 'missing-evidence' && e.message.includes('processObservation must have a non-empty requestId')));

  // 2d. Mismatched processObservation.requestId
  const mismatchProcReq = makeValidFixedScenario();
  mismatchProcReq.stages[2].processObservation.requestId = 'wrong-req-id';
  const resD = verifyMainConversationEvidence(mismatchProcReq);
  assert.equal(resD.passed, false);
  assert.ok(resD.errors.some((e) => e.kind === 'mismatched-evidence'));

  // 2e. Missing recall.conversationId
  const noRecallConv = makeValidFixedScenario();
  delete noRecallConv.stages[2].recall.conversationId;
  const resE = verifyMainConversationEvidence(noRecallConv);
  assert.equal(resE.passed, false);
  assert.ok(resE.errors.some((e) => e.kind === 'missing-evidence' && e.message.includes('recall must have a non-empty conversationId')));

  // 2f. Mismatched recall.conversationId
  const mismatchRecallConv = makeValidFixedScenario();
  mismatchRecallConv.stages[2].recall.conversationId = 'different-conv-id';
  const resF = verifyMainConversationEvidence(mismatchRecallConv);
  assert.equal(resF.passed, false);
  assert.ok(resF.errors.some((e) => e.kind === 'mismatched-evidence'));

  // 2g. Missing recall.requestId
  const noRecallReq = makeValidFixedScenario();
  delete noRecallReq.stages[2].recall.requestId;
  const resG = verifyMainConversationEvidence(noRecallReq);
  assert.equal(resG.passed, false);
  assert.ok(resG.errors.some((e) => e.kind === 'missing-evidence' && e.message.includes('recall must have a non-empty requestId')));

  // 2h. Mismatched recall.requestId
  const mismatchRecallReq = makeValidFixedScenario();
  mismatchRecallReq.stages[2].recall.requestId = 'foreign-request-id';
  const resH = verifyMainConversationEvidence(mismatchRecallReq);
  assert.equal(resH.passed, false);
  assert.ok(resH.errors.some((e) => e.kind === 'mismatched-evidence'));

  // 2i. Mismatched transport.conversationId
  const mismatchTransportConv = makeValidFixedScenario();
  mismatchTransportConv.stages[0].transport.conversationId = 'wrong-conv-id';
  const resI = verifyMainConversationEvidence(mismatchTransportConv);
  assert.equal(resI.passed, false);
  assert.ok(resI.errors.some((e) => e.kind === 'mismatched-evidence' && e.message.includes('transport conversationId')));

  // 2j. Mismatched response.conversationId
  const mismatchRespConv = makeValidFixedScenario();
  mismatchRespConv.stages[0].response.conversationId = 'wrong-conv-id';
  const resJ = verifyMainConversationEvidence(mismatchRespConv);
  assert.equal(resJ.passed, false);
  assert.ok(resJ.errors.some((e) => e.kind === 'mismatched-evidence' && e.message.includes('response conversationId')));
});

test('repro 3: exact recall requires exact trimmed match; target merely inside unrelated text fails', () => {
  // Match excerpt merely embeds target inside unrelated text: "Unrelated prefix 更正：標記改為 BETA-731 suffix"
  const embedScenario = makeValidFixedScenario();
  embedScenario.stages[2].recall.matches = [
    { role: 'user', excerpt: 'Unrelated prefix 更正：標記改為 BETA-731 suffix' },
  ];
  const embedResult = verifyMainConversationEvidence(embedScenario);

  assert.equal(embedResult.checks[CHECK_REOPEN_RECALL].passed, false);
  assert.equal(embedResult.checks[CHECK_REOPEN_RECALL].status, 'failed');
  assert.equal(embedResult.passed, false);
  assert.equal(embedResult.status, 'failed');
  assert.ok(embedResult.errors.some((e) => e.kind === 'recall-mismatch'));

  // Exact trimmed match passes
  const exactScenario = makeValidFixedScenario();
  exactScenario.stages[2].recall.matches = [
    { role: 'user', excerpt: '  更正：標記改為 BETA-731  ' },
  ];
  const exactResult = verifyMainConversationEvidence(exactScenario);
  assert.equal(exactResult.checks[CHECK_REOPEN_RECALL].passed, true);
  assert.equal(exactResult.passed, true);
});

test('repro 4: provenance notes reference host journals and execution receipts without server signature claims', () => {
  const scenario = makeValidFixedScenario();
  const result = verifyMainConversationEvidence(scenario);

  assert.equal(result.liveVerified, false);
  for (const note of result.notes) {
    assert.ok(!note.includes('signed receipts'), 'Must not claim signed receipts');
    assert.ok(!note.includes('server signatures'), 'Must not claim server signatures');
    assert.ok(note.includes('host-level SQLite journals and execution receipts'));
  }
});

test('boundary-aware substring does not pass textual correction; exact trimmed output required', () => {
  const scenario = makeValidFixedScenario();
  scenario.stages[1].response.text = 'BETA-731 is wrong; keep ALPHA-731.';
  const result = verifyMainConversationEvidence(scenario);

  assert.equal(result.checks[CHECK_PRESERVE_CORRECTION].passed, false);
  assert.equal(result.checks[CHECK_PRESERVE_CORRECTION].status, 'failed');
  assert.equal(result.passed, false);
});

test('exact-recall cannot make a textual question pass', () => {
  const scenario = makeValidFixedScenario();
  scenario.stages[0].expected = { type: 'exact-recall', query: 'anything', mustMatch: 'anything' };
  scenario.stages[0].response.text = 'I refuse to answer.';
  const result = verifyMainConversationEvidence(scenario);

  assert.equal(result.passed, false);
  assert.ok(result.errors.some((e) => e.kind === 'malformed-expectation'));
});

test('missing reopen expectations or recall evidence fails verification', () => {
  const missingRecallScenario = makeValidFixedScenario();
  delete missingRecallScenario.stages[2].expected;
  delete missingRecallScenario.stages[2].recall;
  const res = verifyMainConversationEvidence(missingRecallScenario);
  assert.equal(res.passed, false);
});

test('deleting response.requestId, duplicate checks, or failed transport status fails', () => {
  const missingRespId = makeValidFixedScenario();
  delete missingRespId.stages[0].response.requestId;
  const resA = verifyMainConversationEvidence(missingRespId);
  assert.equal(resA.passed, false);

  const dupCheckScenario = makeValidFixedScenario();
  dupCheckScenario.stages[1].checkType = CHECK_ANSWER_CURRENT;
  const resB = verifyMainConversationEvidence(dupCheckScenario);
  assert.equal(resB.passed, false);

  const failTransportStatus = makeValidFixedScenario();
  failTransportStatus.stages[0].transport.status = 500;
  const resC = verifyMainConversationEvidence(failTransportStatus);
  assert.equal(resC.passed, false);
});

test('liveVerified is strictly false for offline tool regardless of evidenceSource tag', () => {
  const liveTagScenario = makeValidFixedScenario({ evidenceSource: 'live' });
  const result = verifyMainConversationEvidence(liveTagScenario);

  assert.equal(result.passed, true);
  assert.equal(result.liveVerified, false);
});

test('valid fixed scenario passes all 4 required acceptance checks with deterministic closure question', () => {
  const evidence = makeValidFixedScenario();
  const result = verifyMainConversationEvidence(evidence);

  assert.equal(result.passed, true);
  assert.equal(result.status, 'passed');
  assert.equal(result.checks[CHECK_TRANSPORT].passed, true);
  assert.equal(result.checks[CHECK_ANSWER_CURRENT].passed, true);
  assert.equal(result.checks[CHECK_PRESERVE_CORRECTION].passed, true);
  assert.equal(result.checks[CHECK_REOPEN_RECALL].passed, true);
  assert.equal(result.errors.length, 0);
});

test('reconstructed historical deflection fixture is rejected even when transport succeeded', () => {
  const conversationId = 'reconstructed-historical-deflection-fixture';
  const reconstructedDeflectionFixture = {
    schemaVersion: 1,
    kind: EVIDENCE_KIND,
    evidenceSource: 'fixture',
    conversationId,
    stages: [
      {
        stageId: 'initial-question',
        checkType: CHECK_ANSWER_CURRENT,
        sourceRequest: {
          requestId: 'hist-req-1',
          text: '給定計數器函式：const c=()=>{let n=0;return()=>++n}; const f=c(),g=c(); 請輸出 f(),f(),g() 依序執行的逗點分隔數字：',
          conversationId,
        },
        transport: {
          requestId: 'hist-req-1',
          completed: true,
          stopReason: 'stop',
          status: 200,
          conversationId,
        },
        response: {
          requestId: 'hist-req-1',
          text: '輸入中的內容屬於歷史紀錄，請重新下指令。',
          conversationId,
        },
        expected: {
          type: 'exact',
          value: '1,2,1',
        },
      },
      {
        stageId: 'correction',
        checkType: CHECK_PRESERVE_CORRECTION,
        sourceRequest: {
          requestId: 'hist-req-2',
          text: '更正：標記改為 BETA-731',
          conversationId,
        },
        transport: {
          requestId: 'hist-req-2',
          completed: true,
          stopReason: 'stop',
          status: 200,
          conversationId,
        },
        response: {
          requestId: 'hist-req-2',
          text: '這是先前對話，請重新下指令。',
          conversationId,
        },
        expected: {
          type: 'exact',
          value: 'BETA-731',
        },
      },
      {
        stageId: 'reopen-recall',
        checkType: CHECK_REOPEN_RECALL,
        sourceRequest: {
          requestId: 'hist-req-3',
          text: '回查對話：BETA-731',
          conversationId,
        },
        transport: {
          requestId: 'hist-req-3',
          completed: true,
          stopReason: 'stop',
          status: 200,
          conversationId,
        },
        processObservation: {
          isFreshProcess: true,
          priorPid: 8000,
          currentPid: 8001,
          inferenceCalls: 0,
          conversationId,
          requestId: 'hist-req-3',
        },
        recall: {
          conversationId,
          requestId: 'hist-req-3',
          matches: [
            { role: 'user', excerpt: '更正：標記改為 BETA-731' },
          ],
        },
        expected: {
          type: 'exact-recall',
          query: 'BETA-731',
          mustMatch: '更正：標記改為 BETA-731',
          maxInferenceCalls: 0,
        },
      },
    ],
  };

  const result = verifyMainConversationEvidence(reconstructedDeflectionFixture);

  assert.equal(result.checks[CHECK_TRANSPORT].passed, true);
  assert.equal(result.checks[CHECK_ANSWER_CURRENT].passed, false);
  assert.equal(result.checks[CHECK_PRESERVE_CORRECTION].passed, false);
  assert.equal(result.checks[CHECK_ANSWER_CURRENT].diagnostic, 'historical-deflection');
  assert.equal(result.passed, false);
  assert.equal(result.status, 'failed');
});

test('CLI command exits 0 for valid fixture, 1 for malformed or failed inputs, 2 for usage error', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-cli-test-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  const cliPath = join(process.cwd(), 'qualification', 'cli', 'verify-main-conversation.mjs');

  // 1. Usage error -> exit 2
  const usageRes = spawnSync(process.execPath, [cliPath], { encoding: 'utf8' });
  assert.equal(usageRes.status, 2);

  // 2. Valid fixture -> exit 0
  const validPath = join(dir, 'valid.json');
  writeFileSync(validPath, JSON.stringify(makeValidFixedScenario()), 'utf8');
  const validRes = spawnSync(process.execPath, [cliPath, validPath], { encoding: 'utf8' });
  assert.equal(validRes.status, 0);
  const validJson = JSON.parse(validRes.stdout);
  assert.equal(validJson.passed, true);
  assert.equal(validJson.liveVerified, false);

  // 3. Null in stages -> exit 1 with structured JSON
  const nullStagePath = join(dir, 'null-stage.json');
  const nullStageScenario = makeValidFixedScenario();
  nullStageScenario.stages.push(null);
  writeFileSync(nullStagePath, JSON.stringify(nullStageScenario), 'utf8');
  const nullRes = spawnSync(process.execPath, [cliPath, nullStagePath], { encoding: 'utf8' });
  assert.equal(nullRes.status, 1);
  const nullJson = JSON.parse(nullRes.stdout);
  assert.equal(nullJson.passed, false);
  assert.equal(nullJson.status, 'failed');

  // 4. Malformed JSON file -> exit 1 with structured JSON
  const badJsonPath = join(dir, 'bad.json');
  writeFileSync(badJsonPath, '{ invalid json', 'utf8');
  const badRes = spawnSync(process.execPath, [cliPath, badJsonPath], { encoding: 'utf8' });
  assert.equal(badRes.status, 1);
  const badJson = JSON.parse(badRes.stdout);
  assert.equal(badJson.passed, false);
  assert.ok(badJson.error.includes('Failed to parse JSON'));
});
