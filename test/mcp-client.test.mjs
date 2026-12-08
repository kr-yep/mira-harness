import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalMcpClient, validateMcpServers } from '../src/runtime/mcp/mcp-client.ts';
import { PrivacyVault } from '../src/runtime/privacy/privacy-filter.ts';

const MOCK_MCP_SERVER = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'echo_env', description: 'Echo input and check env', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
      { name: 'slow_op', description: 'Sleeps longer than timeout', inputSchema: { type: 'object', properties: {} } },
    ] } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    if (name === 'slow_op') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'late' }] } }) + '\\n');
      }, 5000).unref();
      return;
    }
    const payload = {
      receivedText: args?.text ?? '',
      sawSecret: Boolean(process.env.MIRA_TEST_UNLISTED_SECRET),
      allowedVal: process.env.MIRA_TEST_ALLOWED_VAR ?? null,
    };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
    }) + '\\n');
  }
});
`;

test('validateMcpServers rejects relative commands and malformed configs', () => {
  assert.throws(() => validateMcpServers([{ id: 'bad', command: 'relative/bin' }]), /invalid-mcp-server-config/);
  assert.throws(() => validateMcpServers([{ id: 'BAD ID', command: process.execPath }]), /invalid-mcp-server-config/);
  assert.throws(() => validateMcpServers([
    { id: 'dup', command: process.execPath },
    { id: 'dup', command: process.execPath },
  ]), /invalid-mcp-server-config/);
});

test('LocalMcpClient discovers tools, isolates env, applies PrivacyVault, and enforces timeouts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-mcp-test-'));
  const serverScript = join(dir, 'mock-mcp.mjs');
  writeFileSync(serverScript, MOCK_MCP_SERVER, 'utf8');

  const prevSecret = process.env.MIRA_TEST_UNLISTED_SECRET;
  const prevAllowed = process.env.MIRA_TEST_ALLOWED_VAR;
  process.env.MIRA_TEST_UNLISTED_SECRET = 'super-secret-value';
  process.env.MIRA_TEST_ALLOWED_VAR = 'explicitly-allowed';

  const client = new LocalMcpClient({
    id: 'mock',
    command: process.execPath,
    args: [serverScript],
    envAllowlist: ['MIRA_TEST_ALLOWED_VAR'],
    timeoutMs: 1200,
  });

  try {
    const tools = await client.connect();
    assert.deepEqual(tools.map(t => t.name), ['echo_env', 'slow_op']);

    // 1. Env isolation + raw echo
    const res1 = await client.callTool('echo_env', { text: 'hello world' });
    assert.equal(res1.isError, false);
    const parsed1 = JSON.parse(res1.text);
    assert.equal(parsed1.receivedText, 'hello world');
    assert.equal(parsed1.sawSecret, false, 'Unlisted secret env var must NOT leak to MCP subprocess');
    assert.equal(parsed1.allowedVal, 'explicitly-allowed');

    // 2. PrivacyVault masking outbound & restoring inbound
    let savedEntries = [];
    const vault = new PrivacyVault({ load: () => savedEntries, save: entries => { savedEntries = entries; } });
    const rules = { terms: ['SecretProjectAlpha'] };
    const res2 = await client.callTool(
      'echo_env',
      { text: 'Contact alice@example.com about SecretProjectAlpha' },
      { privacy: { vault, rules } },
    );
    const parsed2 = JSON.parse(res2.text);
    // Notice: after vault.restore(), the returned text has the original terms back,
    // AND vault.size proves masking actually occurred before crossing stdio!
    assert.ok(vault.size >= 2, 'PrivacyVault should have masked email and private term');
    assert.match(parsed2.receivedText, /alice@example\.com/);
    assert.match(parsed2.receivedText, /SecretProjectAlpha/);

    // 3. Timeout enforcement
    await assert.rejects(() => client.callTool('slow_op', {}), /mcp-request-timeout/);
  } finally {
    await client.close();
    if (prevSecret === undefined) delete process.env.MIRA_TEST_UNLISTED_SECRET;
    else process.env.MIRA_TEST_UNLISTED_SECRET = prevSecret;
    if (prevAllowed === undefined) delete process.env.MIRA_TEST_ALLOWED_VAR;
    else process.env.MIRA_TEST_ALLOWED_VAR = prevAllowed;
    rmSync(dir, { recursive: true, force: true });
  }
});
