// SYNTHETIC ONLY. These are not real models, prices or Artificial Analysis scores.
export const fixtureNow = Date.parse('2026-01-02T00:00:00Z');
export const fixtureTask = {
  type: 'coding', dataClass: 'public',
  allowedEndpointIds: ['mock/economy/host-a', 'mock/strong/host-b'],
  requiredCapabilities: ['tools'], minQuality: 70,
  inputTokenUpperBound: 2000, maxOutputTokens: 1000, maxRequestMicros: 100_000,
};

function endpoint(id, modelId, upstream, score, inputRate, outputRate) {
  return {
    id, modelId, gateway: 'mock', upstream, synthetic: true, available: true,
    dataClasses: ['public'], capabilities: ['tools'], contextWindow: 16000, maxOutputTokens: 4000,
    quality: {
      modelId, taskType: 'coding', score,
      source: 'synthetic-fixture-not-artificial-analysis', observedAt: '2026-01-01T00:00:00Z',
    },
    pricing: {
      kind: 'flat-token', inputMicrosPerMillion: inputRate, outputMicrosPerMillion: outputRate,
      requestFeeMicros: 0, source: 'synthetic-fixture-not-billing', observedAt: '2026-01-01T00:00:00Z',
    },
  };
}

export const fixtureCandidates = [
  endpoint('mock/economy/host-a', 'mock-economy-v1', 'host-a', 75, 1_000_000, 2_000_000),
  endpoint('mock/strong/host-b', 'mock-strong-v1', 'host-b', 90, 5_000_000, 10_000_000),
];
