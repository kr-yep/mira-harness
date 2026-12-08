#!/usr/bin/env node
// CLI entrypoint for Mira main-conversation offline verification.
// Usage: node qualification/cli/verify-main-conversation.mjs <path-to-evidence.json>

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verifyMainConversationEvidence } from '../lib/main-conversation-verification.mjs';

function run() {
  const filePath = process.argv[2];
  if (!filePath || filePath === '--help' || filePath === '-h') {
    process.stderr.write(
      'Usage: node qualification/cli/verify-main-conversation.mjs <evidence.json>\n' +
      'Evaluates transport completion, answering current question, preserving correction,\n' +
      'and fresh-process recall after reopening. Outputs structured JSON verification result.\n' +
      'Exits with 0 on overall pass, 1 on fail/unverified, 2 on usage error.\n'
    );
    process.exit(2);
  }

  let rawContent;
  let parsed;
  try {
    const fullPath = resolve(process.cwd(), filePath);
    rawContent = readFileSync(fullPath, 'utf8');
  } catch (err) {
    const output = {
      schemaVersion: 1,
      kind: 'main-conversation-verification-result',
      passed: false,
      status: 'failed',
      liveVerified: false,
      error: `Failed to read file "${filePath}": ${err.message}`,
    };
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
    process.exit(1);
  }

  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    const output = {
      schemaVersion: 1,
      kind: 'main-conversation-verification-result',
      passed: false,
      status: 'failed',
      liveVerified: false,
      error: `Failed to parse JSON in "${filePath}": ${err.message}`,
    };
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
    process.exit(1);
  }

  const result = verifyMainConversationEvidence(parsed);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');

  if (!result.passed) {
    process.exit(1);
  }
  process.exit(0);
}

run();
