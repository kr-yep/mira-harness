import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { PastedImageStore, detectImageMime, validateImageRefs } from '../src/runtime/knowledge/pasted-images.ts';
import { localMainPacket, validateLocalMainConfig } from '../src/runtime/providers/local-main-connection.ts';
import { MainService } from '../src/runtime/main/main-service.ts';
import { serveMainWeb } from '../src/runtime/host/web-service.ts';

// Minimal valid 1x1 red PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('detectImageMime and PastedImageStore validate magic bytes, bind requests, and reject tampering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-pasted-images-'));
  try {
    assert.equal(detectImageMime(TINY_PNG), 'image/png');
    assert.equal(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
    assert.equal(detectImageMime(Buffer.from('RIFF1234WEBP', 'ascii')), 'image/webp');
    assert.equal(detectImageMime(Buffer.from('not an image')), null);

    const store = new PastedImageStore(dir);
    assert.throws(() => store.save(Buffer.from('hello world').toString('base64'), 'fake.png'), /unsupported-image-format/);

    const saved = store.save(TINY_PNG.toString('base64'), 'clip.png');
    assert.equal(saved.mimeType, 'image/png');
    assert.equal(saved.name, 'clip.png');
    assert.equal(saved.bytes, TINY_PNG.length);
    assert.ok(store.has(saved));

    store.bindRequest('req-1', [saved]);
    const loaded = store.forRequest('req-1');
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].type, 'image');
    assert.equal(loaded[0].mimeType, 'image/png');
    assert.equal(loaded[0].data, TINY_PNG.toString('base64'));

    // Reject >4 images or duplicate image IDs
    assert.throws(() => validateImageRefs([saved, saved]), /invalid-pasted-images/);

    // Detect on-disk tampering
    writeFileSync(join(dir, `${saved.imageId}.png`), Buffer.from('corrupted'));
    assert.throws(() => store.forRequest('req-1'), /pasted-image-corrupted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('localMainPacket emits image_url only when vision is enabled', () => {
  const base = {
    baseUrl: 'http://127.0.0.1:18020/v1',
    model: 'Cyber-Frost-35B',
    contextWindow: 98304,
    maxTokens: 16384,
    reasoning: 'high',
    sampling: 'qwen4-official-v1',
  };
  const ctx = {
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'What color is this pixel?' },
        { type: 'image', data: TINY_PNG.toString('base64'), mimeType: 'image/png' },
      ],
      timestamp: Date.now(),
    }],
  };

  assert.throws(() => localMainPacket(validateLocalMainConfig(base), ctx, { reasoning: 'high' }), /local-main-text-only/);

  const visionCfg = validateLocalMainConfig({ ...base, vision: true });
  const packet = localMainPacket(visionCfg, ctx, { reasoning: 'high' });
  const userMsg = packet.messages.find(m => m.role === 'user');
  assert.ok(Array.isArray(userMsg.content));
  assert.equal(userMsg.content[0].type, 'text');
  assert.equal(userMsg.content[1].type, 'image_url');
  assert.equal(userMsg.content[1].image_url.url, `data:image/png;base64,${TINY_PNG.toString('base64')}`);
});

test('POST /api/images and POST /api/messages forward verified images to main.run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-web-images-'));
  let receivedImages = null;
  let web;
  let service;
  try {
    const fakeMain = (workId) => ({
      binding: { workId, revision: 1 },
      inputFilesIdentity: undefined,
      documentInputIdentity: undefined,
      localWorkersRunning: () => 0,
      status: () => ({ binding: { workId, revision: 1 }, active: null, unresolvedCalls: [], workers: [], usage: [], workspace: null, discussions: [] }),
      prepareInput: (id, revision, message) => ({ requestId: id, revision, message }),
      receipt: () => ({}),
      planInputRefresh: () => undefined,
      planContinuation: () => undefined,
      assertContinuationSafe: () => {},
      filterKnowledgeOutcome: (o) => o,
      continuationPhase: (id, revision, message) => ({ requestId: id, revision, message }),
      run: async (_reqId, _msg, _signal, images) => {
        receivedImages = images ?? [];
        return { state: 'answered', message: `saw ${receivedImages.length} image(s)` };
      },
      close: async () => {},
    });

    service = new MainService({
      inboxFile: join(dir, 'inbox.sqlite'),
      openWork: async (workId) => fakeMain(workId),
    });
    const chat = service.createConversation('init-chat');
    const accessCode = randomBytes(32).toString('base64url');
    web = await serveMainWeb({
      service,
      workId: chat.workId,
      conversationId: chat.id,
      accessCode,
      port: 0,
      conversations: true,
    });

    const login = await fetch(`${web.origin}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: web.origin },
      body: JSON.stringify({ code: accessCode }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const { csrf } = await login.json();

    // Upload a valid PNG
    const up = await fetch(`${web.origin}/api/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: web.origin, cookie, 'x-mira-csrf': csrf },
      body: JSON.stringify({ dataBase64: TINY_PNG.toString('base64'), name: 'pixel.png' }),
    });
    assert.equal(up.status, 201);
    const img = await up.json();
    assert.equal(img.mimeType, 'image/png');

    // Submit message referencing uploaded image
    const msg = await fetch(`${web.origin}/api/messages?conversation=${encodeURIComponent(chat.id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: web.origin, cookie, 'x-mira-csrf': csrf },
      body: JSON.stringify({
        clientRequestId: 'img-msg-1',
        message: 'describe this screenshot',
        revision: 1,
        images: [{ imageId: img.imageId, mimeType: img.mimeType, name: img.name }],
      }),
    });
    assert.equal(msg.status, 202);

    // Wait for service execution
    for (let i = 0; i < 40 && !receivedImages; i++) await new Promise(r => setTimeout(r, 25));
    assert.ok(Array.isArray(receivedImages));
    assert.equal(receivedImages.length, 1);
    assert.equal(receivedImages[0].type, 'image');
    assert.equal(receivedImages[0].data, TINY_PNG.toString('base64'));
  } finally {
    await web?.close().catch(() => {});
    await service?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
