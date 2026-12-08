export const PUBLIC_SYSTEM_PROMPT = 'You are testing a public, disposable coding fixture. Use only the provided fixture tools. Read the fixture, fix its bug, then verify it. Do not change the specification. Be concise. No filesystem, shell, network or private project is available.';
export const PUBLIC_TASK = 'Fix add(a, b) so it returns the sum of two finite numbers. Read, write, and verify the fixture using tools, then report the result.';

// Model-generated code is NEVER evaluated, imported, or run on the credential-bearing host.
// The tiny accepted grammar has a direct arithmetic interpretation, not a JS sandbox.
export function verifyAdditionSource(source) {
  const match = /^\s*export\s+function\s+add\s*\(\s*a\s*,\s*b\s*\)\s*\{\s*return\s+a\s*([+*/-])\s*b\s*;?\s*\}\s*$/.exec(source);
  if (!match) return { passed: false, reason: 'Use exactly export function add(a, b) { return a OP b; } with one arithmetic operator. No other code is permitted.' };
  const operation = { '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b }[match[1]];
  const cases = [[2, 3, 5], [-2, 3, 1], [0, 0, 0], [1.5, 2.25, 3.75], [-3, -7, -10]];
  const passedCases = cases.filter(([a, b, expected]) => operation(a, b) === expected).length;
  return { passed: passedCases === cases.length, passedCases, totalCases: cases.length,
    method: 'restricted-grammar-arithmetic-interpretation-not-arbitrary-JS-execution' };
}

export function createPublicFixture(Type) {
  let source = 'export function add(a, b) { return a - b; }\n';
  const events = [];
  const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], details: {} });
  const tools = [{
    name: 'read_fixture', label: 'Read public fixture', description: 'Read the disposable addition source and immutable specification.',
    parameters: Type.Object({}), execute: async () => {
      events.push('read');
      return result({ source, specification: 'add(a,b) returns their numeric sum. Preserve export function add(a, b) { return a OP b; } with one operator; no other code.' });
    },
  }, {
    name: 'write_fixture', label: 'Write public fixture', description: 'Replace ONLY the in-memory fixture source. No path or host file access.',
    parameters: Type.Object({ source: Type.String({ maxLength: 512 }) }, { additionalProperties: false }),
    execute: async (_id, args) => {
      if (typeof args?.source !== 'string' || args.source.length > 512) return result({ error: 'invalid-source' });
      source = args.source;
      events.push('write');
      return result({ written: true });
    },
  }, {
    name: 'verify_fixture', label: 'Verify public fixture', description: 'Check the fixed restricted grammar and five immutable arithmetic cases. No shell or arbitrary code execution.',
    parameters: Type.Object({}), execute: async () => { events.push('verify'); return result(verifyAdditionSource(source)); },
  }];
  return { tools, snapshot: () => ({ source, events: [...events], verification: verifyAdditionSource(source) }) };
}
