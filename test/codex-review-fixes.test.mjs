import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LocalMcpClient } from '../src/runtime/mcp/mcp-client.ts';
import { PrivacyVault } from '../src/runtime/privacy/privacy-filter.ts';
import { localMainConnection } from '../src/runtime/providers/local-main-connection.ts';
import { liveStreamHub, withLiveWorkContext } from '../src/runtime/host/live-stream.ts';
import { WorkAuthority } from '../src/runtime/main/work-authority.ts';
import { MainJournal } from '../src/runtime/main/main-journal.ts';
import { openMain } from '../src/runtime/main/main.ts';
import { ServiceInbox } from '../src/runtime/main/service-inbox.ts';
import { PastedImageStore } from '../src/runtime/knowledge/pasted-images.ts';
import { WorkspaceFiles } from '../src/runtime/artifacts/workspace-files.ts';
import { loadTaskRoutingSheet, TaskPreferenceTracker, resolveTaskRoutingView } from '../src/runtime/main/task-routing.ts';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

test('#2 & #12: MCP masks named password fields and object keys, and survives JSON null lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-mcp-fix-'));
  const seenLog = join(dir, 'seen.json');
  const script = join(dir, 'server.mjs');
  writeFileSync(script, `
    import readline from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'notifications/initialized') return;
      if (msg.method === 'initialize') {
        process.stdout.write('null\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write('null\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'inspect', description: 'inspect args', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        writeFileSync(${JSON.stringify(seenLog)}, JSON.stringify(msg.params.arguments), 'utf8');
        process.stdout.write('null\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(msg.params.arguments) }] } }) + '\\n');
      }
    });
  `, 'utf8');

  const client = new LocalMcpClient({ id: 'fix', command: process.execPath, args: [script], timeoutMs: 5000 });
  try {
    await client.connect();
    let entries = [];
    const vault = new PrivacyVault({ load: () => entries, save: v => { entries = v; } });
    const res = await client.callTool('inspect', {
      password: 'example-P4ssw0rd-value',
      metadata: { 'alice@example.com': 'user' },
    }, { privacy: { vault, rules: { terms: [] } } });

    const rawSeenByServer = readFileSync(seenLog, 'utf8');
    assert.ok(!rawSeenByServer.includes('example-P4ssw0rd-value'), 'Named password field must not reach MCP server unmasked');
    assert.ok(!rawSeenByServer.includes('alice@example.com'), 'Sensitive object key must not reach MCP server unmasked');
    assert.ok(!res.text.includes('example-P4ssw0rd-value'), 'Redacted password must stay redacted on return');
    assert.ok(!res.text.includes('alice@example.com'), 'Masked email must stay redacted on return');
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#3 & #6: local SSE preserves split multi-byte UTF-8 and emits strictly attributed workId + generationId', async () => {
  const srv = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk1 = Buffer.from('data: {"id":"c1","model":"Cyber-Frost-35B","choices":[{"delta":{"content":"你好"},"finish_reason":null}]}\n\n', 'utf8');
    // Split directly inside the 3-byte UTF-8 sequence of '你'
    const idx = chunk1.indexOf(Buffer.from('你', 'utf8')) + 1;
    res.write(chunk1.subarray(0, idx));
    setTimeout(() => {
      res.write(chunk1.subarray(idx));
      res.write('data: {"id":"c1","model":"Cyber-Frost-35B","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    }, 10);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const seenEvents = [];
  const unsub = liveStreamHub.subscribe(ev => seenEvents.push(ev));

  try {
    const conn = localMainConnection({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'Cyber-Frost-35B',
      contextWindow: 32768,
      maxTokens: 1024,
      reasoning: 'none',
      streaming: true,
    });
    const model = conn.models.getModel('local-openai', 'Cyber-Frost-35B');

    // Call wrapped in work-A context -> deltas attributed exclusively to work-A with generationId
    const s1 = withLiveWorkContext('work-A', () =>
      conn.models.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }, { apiKey: 'local-no-secret' }),
    );
    const msg1 = await s1.result();
    const text1 = msg1.content.filter(p => p.type === 'text').map(p => p.text).join('');
    assert.equal(text1, '你好', 'Multi-byte UTF-8 split across TCP chunks must decode cleanly without U+FFFD');
    assert.ok(seenEvents.some(e => e.kind === 'delta' && e.workId === 'work-A' && typeof e.generationId === 'string' && e.text === '你好'));
    assert.ok(seenEvents.some(e => e.kind === 'delta-done' && e.workId === 'work-A'));

    // Call WITHOUT work context -> zero liveStreamHub broadcasts
    const before = seenEvents.length;
    const s2 = conn.models.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 2 }] }, { apiKey: 'local-no-secret' });
    await s2.result();
    assert.equal(seenEvents.length, before, 'Unattributed local calls must not broadcast to liveStreamHub');
  } finally {
    unsub();
    await new Promise(r => srv.close(r));
  }
});

test('#5: dev-projects-mcp rejects 8.3 short aliases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-mcp-alias-'));
  mkdirSync(join(dir, 'app'), { recursive: true });
  writeFileSync(join(dir, 'app', 'credentials.json'), '{"secret":"no"}\n', 'utf8');
  const client = new LocalMcpClient({ id: 'dp', command: process.execPath, args: [resolve('scripts/dev-projects-mcp.mjs'), '--root', dir], timeoutMs: 5000 });
  try {
    await client.connect();
    const res = await client.callTool('read_project_file', { path: 'app/CREDEN~1.JSO' });
    assert.equal(res.isError, true);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#13: WorkspaceFiles.restoreBackup rejects tampered backup bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-backup-verify-'));
  const wsRoot = join(dir, 'ws');
  const stateDir = join(dir, 'state');
  mkdirSync(wsRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(wsRoot, 'a.txt'), 'original\n', 'utf8');

  const authority = new WorkAuthority(join(stateDir, 'work.sqlite'));
  const journal = new MainJournal(join(stateDir, 'main.sqlite'), { id: 'g', provider: 'faux', model: 'faux-1', maxCalls: 10, expiresAt: Date.now() + 60000 });
  const work = authority.create('bak-verify');
  const binding = { workId: work.id, revision: work.revision };

  try {
    const ws = new WorkspaceFiles(authority, journal, binding, {
      root: wsRoot, files: ['a.txt'], writablePaths: ['a.txt'], execution: 'trusted-local',
      checks: [{ id: 'ok', description: 'ok', executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 }],
    }, stateDir);
    ws.readFiles(['a.txt']);
    await ws.write([{ path: 'a.txt', bytes: Buffer.from('modified\n', 'utf8') }], 'read', { drafter: 'test' });
    const diffsBefore = ws.recentDiffs();
    assert.equal(diffsBefore[0].restorable, true);

    // Tamper with backup file on disk
    const records = journal.entries('workspace-write:');
    writeFileSync(records[0].files[0].backup, 'TAMPERED!\n', 'utf8');

    const diffsAfter = ws.recentDiffs();
    assert.equal(diffsAfter[0].restorable, false);
    assert.throws(() => ws.restoreBackup(diffsBefore[0].writeId, 'a.txt'), /workspace-backup-unavailable/);
  } finally {
    journal.close();
    authority.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#16 & #17: TaskPreferenceTracker preserves concurrent writers and never auto-shifts to paid OpenRouter', () => {
  let shared;
  const store = { load: () => shared, save: s => { shared = s; } };
  const trackerA = new TaskPreferenceTracker(store);
  const trackerB = new TaskPreferenceTracker(store);

  trackerA.recordSelection('creative-writing', 'claude-agent', 1);
  trackerA.recordSelection('creative-writing', 'claude-agent', 2);
  // B opened before A learned creative-writing, now records a different category
  trackerB.recordSelection('multi-file-code', 'pi-agent', 3);
  trackerB.recordSelection('multi-file-code', 'pi-agent', 4);

  const finalPrefs = trackerA.snapshot();
  assert.equal(finalPrefs.learned['creative-writing']?.route, 'claude-agent');
  assert.equal(finalPrefs.learned['multi-file-code']?.route, 'pi-agent');

  // Even if agy is 'conserve' and openrouter is 'abundant', never auto-shift to paid openrouter
  const sheet = loadTaskRoutingSheet();
  const emptyPrefs = { learned: {}, lastManual: {} };
  const view = resolveTaskRoutingView(sheet, emptyPrefs, { local: 'abundant', agy: 'conserve', openrouter: 'abundant' });
  const creative = view.find(t => t.id === 'creative-writing');
  assert.equal(creative?.recommended, 'agy', 'Eco fallback must never silently shift a subscription task to paid OpenRouter');

  // Paid-only named agent route in paidRoutes is also excluded from eco fallback
  const paidView = resolveTaskRoutingView(sheet, emptyPrefs, { local: 'conserve', 'pi-agent': 'abundant' }, new Set(['openrouter', 'pi-agent']));
  for (const t of paidView) assert.notEqual(t.source === 'eco-conserve-shift' && t.recommended, 'pi-agent');

  // Event ID deduplication prevents a single turn/tool replay (even non-adjacent) from counting twice
  const dedup = new TaskPreferenceTracker(store);
  const first = dedup.recordSelection('short-qa', 'local', 10, 'req-same');
  assert.equal(first.streak, 1);
  assert.equal(first.promoted, false);
  const dup = dedup.recordSelection('short-qa', 'local', 11, 'req-same');
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.streak, 1);
  assert.equal(dup.promoted, false);
  dedup.recordSelection('short-qa', 'agy', 12, 'req-other');
  const nonAdjDup = dedup.recordSelection('short-qa', 'local', 13, 'req-same');
  assert.equal(nonAdjDup.deduplicated, true);
});

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('Pass-2 Medium #1: formal openMain emits live SSE delta + delta-done with exact workId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-main-sse-'));
  const srv = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"id":"c1","model":"Cyber-Frost-35B","choices":[{"delta":{"reasoning_content":"想一下"},"finish_reason":null}]}\n\n');
    res.write('data: {"id":"c1","model":"Cyber-Frost-35B","choices":[{"delta":{"content":"正式回覆"},"finish_reason":null}]}\n\n');
    res.write('data: {"id":"c1","model":"Cyber-Frost-35B","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":8,"total_tokens":28}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const seen = [];
  const unsub = liveStreamHub.subscribe(ev => seen.push(ev));
  let main;
  try {
    const conn = localMainConnection({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'Cyber-Frost-35B',
      contextWindow: 32768,
      maxTokens: 1024,
      reasoning: 'high',
      sampling: 'qwen4-official-v1',
      streaming: true,
    });
    main = await openMain({
      directory: dir,
      workId: 'sse-formal-work',
      grant: { id: 'g-sse', provider: 'local-openai', model: 'Cyber-Frost-35B', maxCalls: 10, expiresAt: Date.now() + 60000 },
      models: conn.models,
      authorize: conn.authorize,
      thinking: 'high',
      sources: [],
    });
    const out = await main.run('req-sse-1', '打個招呼');
    assert.equal(out.state, 'answered');
    assert.match(out.message, /正式回覆/);
    assert.ok(seen.some(e => e.kind === 'delta' && e.workId === 'sse-formal-work' && e.channel === 'thinking' && e.text === '想一下'));
    assert.ok(seen.some(e => e.kind === 'delta' && e.workId === 'sse-formal-work' && e.channel === 'text' && e.text === '正式回覆'));
    assert.ok(seen.some(e => e.kind === 'delta-done' && e.workId === 'sse-formal-work'));
  } finally {
    unsub();
    await main?.close().catch(() => {});
    await new Promise(r => srv.close(r));
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('Pass-2 High #4: cloud Main strips historical pasted images and text-only Main rejects new images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-cloud-img-'));
  const srv = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'c1', model: 'Cyber-Frost-35B',
      choices: [{ message: { role: 'assistant', content: '本機看到了紅色點' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
    }));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  let localMain;
  let cloudMain;
  try {
    const conn = localMainConnection({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'Cyber-Frost-35B',
      contextWindow: 32768,
      maxTokens: 1024,
      reasoning: 'none',
      vision: true,
    });
    localMain = await openMain({
      directory: dir,
      workId: 'img-egress-work',
      grant: { id: 'g-loc', provider: 'local-openai', model: 'Cyber-Frost-35B', maxCalls: 10, expiresAt: Date.now() + 60000 },
      models: conn.models,
      authorize: conn.authorize,
      thinking: 'off',
      sources: [],
    });
    assert.equal(localMain.supportsImages, true);
    const out1 = await localMain.run('req-img-1', '看圖', undefined, [{ type: 'image', data: TINY_PNG.toString('base64'), mimeType: 'image/png' }]);
    assert.equal(out1.state, 'answered');
    await localMain.close();
    localMain = undefined;

    // Re-open the SAME conversation on a cloud provider that declares image input capability
    let cloudSawContext = null;
    const cloudModel = {
      id: 'claude-sonnet', name: 'Claude', api: 'anthropic-messages', provider: 'anthropic',
      baseUrl: 'https://api.example.invalid', reasoning: false, input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096,
    };
    const cloudModels = {
      ...conn.models,
      getModel: (p, m) => (p === 'anthropic' && m === 'claude-sonnet' ? cloudModel : undefined),
      streamSimple: (_model, context) => {
        cloudSawContext = context;
        const s = createAssistantMessageEventStream();
        const msg = {
          role: 'assistant', api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet',
          content: [{ type: 'text', text: '雲端回覆完成' }], stopReason: 'stop', timestamp: Date.now(),
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        queueMicrotask(() => { s.push({ type: 'done', reason: 'stop', message: msg }); s.end(msg); });
        return s;
      },
      completeSimple: (...args) => cloudModels.streamSimple(...args).result(),
      stream: (...args) => cloudModels.streamSimple(...args),
      complete: (...args) => cloudModels.streamSimple(...args).result(),
      getAuth: async () => undefined,
    };
    cloudMain = await openMain({
      directory: dir,
      workId: 'img-egress-work',
      grant: { id: 'g-cld', provider: 'anthropic', model: 'claude-sonnet', maxCalls: 10, expiresAt: Date.now() + 60000 },
      models: cloudModels,
      authorize: async () => ({ apiKey: 'test-key' }),
      thinking: 'off',
      sources: [],
    });
    assert.equal(cloudMain.supportsImages, false);
    await assert.rejects(
      () => cloudMain.run('req-img-2-bad', '再看一張', undefined, [{ type: 'image', data: TINY_PNG.toString('base64'), mimeType: 'image/png' }]),
      /model-images-unsupported/,
    );
    const out2 = await cloudMain.run('req-img-2-text', '接著聊文字');
    assert.equal(out2.state, 'answered');
    assert.ok(cloudSawContext, 'Cloud provider should have received context');
    const serialized = JSON.stringify(cloudSawContext.messages);
    assert.ok(!serialized.includes('"type":"image"'), 'Historical pasted images must NEVER be sent to cloud Main');
    assert.ok(serialized.includes('本機貼圖已省略'), 'Historical pasted image should be replaced with redaction notice');
  } finally {
    await localMain?.close().catch(() => {});
    await cloudMain?.close().catch(() => {});
    await new Promise(r => srv.close(r));
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('Pass-2 High #5 & Medium #3: atomic inbox image binding, retry conflict, project-route block, and conversation scope', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-inbox-img-'));
  const inbox = new ServiceInbox(join(dir, 'inbox.sqlite'));
  const store = new PastedImageStore(join(dir, 'images'));
  try {
    const imgA = store.save(TINY_PNG.toString('base64'), 'a.png', 'conv-1');
    assert.equal(store.hasForConversation('conv-1', imgA), true);
    assert.equal(store.hasForConversation('conv-2', imgA), false);

    const chat = inbox.createConversation('c-init');
    const first = inbox.submit({ conversationId: chat.id, clientRequestId: 'req-atomic', binding: { workId: chat.workId, revision: 1 }, message: 'hello', images: [imgA] });
    assert.equal(first.images?.length, 1);

    // Identical retry succeeds idempotently
    const sameRetry = inbox.submit({ conversationId: chat.id, clientRequestId: 'req-atomic', binding: { workId: chat.workId, revision: 1 }, message: 'hello', images: [imgA] });
    assert.equal(sameRetry.id, first.id);

    // Retry with same clientRequestId but empty or different images throws inbox-request-conflict
    assert.throws(
      () => inbox.submit({ conversationId: chat.id, clientRequestId: 'req-atomic', binding: { workId: chat.workId, revision: 1 }, message: 'hello', images: [] }),
      /inbox-request-conflict/,
    );

    // Project route settlement refuses requests that carry pasted images
    const claim = inbox.claimNext('worker-1');
    assert.ok(claim);
    assert.throws(
      () => inbox.settleProjectRoute(claim, { id: 'proj-1', profileHash: 'a'.repeat(64) }),
      /pasted-image-project-route-unsupported/,
    );

    // Legacy pre-upgrade sidecar migration imports queued req-*.json into inbox_pasted_images
    const legacyReq = inbox.submit({ conversationId: chat.id, clientRequestId: 'req-legacy', binding: { workId: chat.workId, revision: 1 }, message: 'legacy img' });
    store.bindRequest(legacyReq.id, [imgA]);
    const migrated = inbox.migrateLegacyPastedImages(row => store.refsForRequest(row.id));
    assert.equal(migrated, 1);
    const reloaded = inbox.get(legacyReq.id);
    assert.equal(reloaded.images?.length, 1);
    assert.equal(reloaded.images[0].imageId, imgA.imageId);
  } finally {
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pass-2 High #3 & Medium #7: MCP masks nested secrets, rejects schema-incompatible masked numbers, and dev-projects-mcp blocks bad search subdir + survives null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-mcp-pass2-'));
  const seenLog = join(dir, 'seen.json');
  const script = join(dir, 'server.mjs');
  writeFileSync(script, `
    import readline from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'notifications/initialized') return;
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [
          { name: 'loose', description: 'loose', inputSchema: { type: 'object', properties: {} } },
          { name: 'strict_pin', description: 'strict', inputSchema: { type: 'object', properties: { pin: { type: 'integer' } } } },
        ] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        writeFileSync(${JSON.stringify(seenLog)}, JSON.stringify(msg.params.arguments), 'utf8');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } }) + '\\n');
      }
    });
  `, 'utf8');

  const client = new LocalMcpClient({ id: 'p2', command: process.execPath, args: [script], timeoutMs: 5000 });
  const dpRoot = join(dir, 'projects');
  mkdirSync(join(dpRoot, '.git'), { recursive: true });
  writeFileSync(join(dpRoot, '.git', 'config.txt'), 'secret-needle\n', 'utf8');
  mkdirSync(join(dpRoot, 'app'), { recursive: true });
  writeFileSync(join(dpRoot, 'app', 'index.txt'), 'secret-needle\n', 'utf8');
  const dpClient = new LocalMcpClient({ id: 'dp2', command: process.execPath, args: [resolve('scripts/dev-projects-mcp.mjs'), '--root', dpRoot], timeoutMs: 5000 });

  try {
    await client.connect();
    let entries = [];
    const vault = new PrivacyVault({ load: () => entries, save: v => { entries = v; } });
    await client.callTool('loose', {
      password: 'x',
      credentials: { user: 'root-admin', pin: 4321, active: true },
    }, { privacy: { vault, rules: { terms: [] } } });
    const raw = readFileSync(seenLog, 'utf8');
    assert.ok(!raw.includes('"x"'), '1-char password must be masked');
    assert.ok(!raw.includes('root-admin'), 'Value inside credentials container must be masked');
    assert.ok(!raw.includes('4321'), 'Numeric PIN inside credentials must be masked');
    assert.ok(!raw.includes('true'), 'Boolean inside credentials must be masked');

    // Schema-typed integer secret fails closed instead of sending broken type or raw secret
    await assert.rejects(
      () => client.callTool('strict_pin', { pin: 9876 }, { privacy: { vault, rules: { terms: [] } } }),
      /mcp-privacy-schema-incompatible/,
    );

    // dev-projects-mcp search_projects rejects .git subdir instead of stripping it
    await dpClient.connect();
    const badSearch = await dpClient.callTool('search_projects', { query: 'secret-needle', subdir: '.git' });
    assert.equal(badSearch.isError, true);

    // dev-projects-mcp survives raw JSON null line without crashing
    const proc = spawn(process.execPath, [resolve('scripts/dev-projects-mcp.mjs'), '--root', dpRoot], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    proc.stdout.on('data', d => { stdout += d.toString('utf8'); });
    proc.stdin.write('null\n');
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n');
    await new Promise(r => setTimeout(r, 250));
    proc.kill();
    assert.match(stdout, /list_projects/, 'dev-projects-mcp must survive JSON null input');
  } finally {
    await client.close();
    await dpClient.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pass-2 Medium #4 & #5: WorkspaceFiles rejects hashless legacy backups, respects valid(revision), and checks expectedCurrentHash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-bak-pass2-'));
  const wsRoot = join(dir, 'ws'), stateDir = join(dir, 'state');
  mkdirSync(wsRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(wsRoot, 'a.txt'), 'v1\n', 'utf8');

  const authority = new WorkAuthority(join(stateDir, 'work.sqlite'));
  const journal = new MainJournal(join(stateDir, 'main.sqlite'), { id: 'g', provider: 'faux', model: 'faux-1', maxCalls: 10, expiresAt: Date.now() + 60000 });
  const work = authority.create('bak-p2');
  const binding = { workId: work.id, revision: work.revision };
  try {
    const ws = new WorkspaceFiles(authority, journal, binding, {
      root: wsRoot, files: ['a.txt'], writablePaths: ['a.txt'], execution: 'trusted-local',
      checks: [{ id: 'ok', description: 'ok', executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 }],
    }, stateDir);
    ws.readFiles(['a.txt']);
    await ws.write([{ path: 'a.txt', bytes: Buffer.from('v2\n', 'utf8') }], 'read', { drafter: 'test' });
    const diffs = ws.recentDiffs();
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].restorable, true);

    // Invalidated revision hides diffs and blocks restore
    assert.equal(ws.recentDiffs(20, () => false).length, 0);
    assert.throws(() => ws.restoreBackup(diffs[0].writeId, 'a.txt', () => false), /workspace-backup-unavailable/);

    // Mismatched expectedCurrentHash throws workspace-file-changed-on-disk
    assert.throws(() => ws.restoreBackup(diffs[0].writeId, 'a.txt', () => true, '0'.repeat(64)), /workspace-file-changed-on-disk/);

    // Legacy hashless backup record is non-restorable
    const existing = journal.entries('workspace-write:')[0];
    const legacy = structuredClone(existing);
    delete legacy.files[0].backupSha256;
    legacy.at += 1;
    journal.put(`workspace-write:${work.id}:legacy-test`, legacy);
    const allDiffs = ws.recentDiffs();
    const legacyCard = allDiffs.find(d => d.at === legacy.at);
    assert.ok(legacyCard);
    assert.equal(legacyCard.restorable, false);
    assert.throws(() => ws.restoreBackup(legacyCard.writeId, 'a.txt'), /workspace-backup-unavailable/);
  } finally {
    journal.close();
    authority.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pass-2 High #6: every new runtime dependency exists on disk and is listed in release/public-files.json when present', () => {
  const manifestPath = resolve('release/public-files.json');
  const sources = existsSync(manifestPath)
    ? new Set(JSON.parse(readFileSync(manifestPath, 'utf8')).files.map(entry => typeof entry === 'string' ? entry : entry.source))
    : null;
  const required = [
    'config/task-routing-sheet.json',
    'src/runtime/artifacts/line-diff.ts',
    'src/runtime/artifacts/write-hooks.ts',
    'src/runtime/host/live-stream.ts',
    'src/runtime/knowledge/pasted-images.ts',
    'src/runtime/main/task-routing.ts',
    'src/runtime/mcp/mcp-client.ts',
    'scripts/dev-projects-mcp.mjs',
    'scripts/check-web-workspace.mjs',
    'scripts/manage-projects.mjs',
  ];
  for (const rel of required) {
    assert.ok(existsSync(resolve(rel)), `Required runtime file missing on disk: ${rel}`);
    if (sources) assert.ok(sources.has(rel), `release/public-files.json missing ${rel}`);
  }
});
