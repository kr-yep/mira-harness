// Synthetic policy for offline tests. Never used by live scripts as authorization.
export const testPolicy = {
  schemaVersion: 1, timezone: 'Asia/Taipei', monthlyLimitMicros: 100000000,
  confirmedPeriod: '2026-09', openingSpentMicros: 0, trialTaskId: 'openrouter-public-validation-v1',
  trialLimitMicros: 1000000, maxRequestMicros: 400000, maxOutputTokens: 2048,
  maxStepsPerRun: 6, workspaceMaxSteps: 12, dataClass: 'public',
  newPurchasesAllowed: false, privateDataAllowed: false, globalAuthChangesAllowed: false,
};
