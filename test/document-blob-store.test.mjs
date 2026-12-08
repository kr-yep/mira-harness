import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import { DocumentBlobStore as RawDocumentBlobStore } from '../src/runtime/documents/document-blob-store.ts';
const openStores=new Map();
class DocumentBlobStore extends RawDocumentBlobStore {
  constructor(options){super(options);openStores.set(this,path.resolve(options.directory));}
  close(){super.close();openStores.delete(this);}
}

const INTENDED_TEMP_ROOT = fs.realpathSync(os.tmpdir());
const ownedFixtures = new Set();

test('capacity guard owns SQLite writer before any file/claim and rejects asynchronous approval',()=>{
  const dir=createTempDir();let contender,store;
  try{
    let reject=true,calls=0;
    store=new DocumentBlobStore({directory:dir,projectId:'capacity-guard',maxBytes:1024,beforePut:value=>{
      calls++;assert.deepEqual(value,{id:'owned',byteLength:3,existing:calls>2});
      assert.throws(()=>contender.exec('BEGIN IMMEDIATE'),/locked/);
      if(reject)throw Error('capacity-full');
    }});
    contender=new DatabaseSync(path.join(dir,'metadata.sqlite'));contender.exec('PRAGMA busy_timeout=0');
    const input={id:'owned',name:'file.png',bytes:Buffer.from([0,255,128]),policyHash:'a'.repeat(64)};
    assert.throws(()=>store.put(input),/capacity-full/);
    assert.deepEqual(fs.readdirSync(path.join(dir,'blobs')),[]);
    assert.equal(contender.prepare('SELECT count(*) n FROM blob_metadata').get().n,0);
    reject=false;const metadata=store.put(input);assert.equal(metadata.byteLength,3);assert.deepEqual(store.put(input),metadata);
    contender.exec('BEGIN IMMEDIATE');contender.exec('ROLLBACK');store.close();
    store=new DocumentBlobStore({directory:dir,projectId:'capacity-guard',maxBytes:1024,beforePut:()=>Promise.resolve()});
    assert.throws(()=>store.put({...input,id:'new'}),/synchronous void/);
    assert.equal(fs.readdirSync(path.join(dir,'blobs')).length,1);
    assert.equal(contender.prepare('SELECT count(*) n FROM blob_metadata').get().n,1);
  }finally{contender?.close();store?.close();cleanTempDir(dir);}
});

function createTempDir(prefix = 'mira-blob-test-') {
  const dir = fs.mkdtempSync(path.join(INTENDED_TEMP_ROOT, prefix));
  const real = fs.realpathSync(dir); ownedFixtures.add(real); return real;
}

function cleanTempDir(dir) {
  if (typeof dir !== 'string' || dir.length === 0) {
    throw new Error('cleanTempDir requires a non-empty directory path');
  }
  const resolved = path.resolve(dir);
  for(const [store,root] of openStores)if(root===resolved)store.close();
  let realDir;
  try {
    realDir = fs.realpathSync(resolved);
  } catch {
    return;
  }
  if (!ownedFixtures.has(realDir) || path.resolve(dir) !== realDir) throw new Error('Cleanup target is not exact owned fixture');
  // Verify target is strictly within intended temporary root and starts with expected prefix
  const relative = path.relative(INTENDED_TEMP_ROOT, realDir);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Safety violation: cleanup path ${realDir} is outside intended temp root ${INTENDED_TEMP_ROOT}`);
  }
  const baseName = path.basename(realDir);
  if (!baseName.startsWith('mira-blob-test-')) {
    throw new Error(`Safety violation: cleanup path ${realDir} does not match fixture prefix`);
  }

  fs.rmSync(realDir, { recursive: true, force: true });
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('1. Exact binary storage, idempotency, and reopen namespace persistence', (t) => {
  const tempDir = createTempDir();
  const projectId = 'proj-alpha-123';
  const policyHash = 'a'.repeat(64);
  const rawBytes = Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x00]); // Non-UTF8 & NUL bytes

  try {
    const store = new DocumentBlobStore({
      directory: tempDir,
      projectId,
      maxBytes: 10 * 1024 * 1024,
    });

    const putResult = store.put({
      id: 'doc-001',
      name: 'binary-file.bin',
      bytes: rawBytes,
      policyHash,
    });

    assert.equal(putResult.id, 'doc-001');
    assert.equal(putResult.name, 'binary-file.bin');
    assert.equal(putResult.version, 1);
    assert.equal(putResult.hash, sha256(rawBytes));
    assert.equal(putResult.byteLength, rawBytes.length);
    assert.equal(putResult.policyHash, policyHash);
    assert.equal(putResult.status, 'included');

    // Idempotent put
    const idempotentResult = store.put({
      id: 'doc-001',
      name: 'binary-file.bin',
      bytes: rawBytes,
      policyHash,
    });
    assert.deepEqual(idempotentResult, putResult);

    // Read bytes
    const readBytes = store.read({
      id: 'doc-001',
      hash: putResult.hash,
      policyHash,
    });
    assert.equal(Buffer.compare(readBytes, rawBytes), 0);

    // Inspect
    const inspected = store.inspect('doc-001');
    assert.deepEqual(inspected, putResult);

    store.close();

    // Reopen same store directory with same projectId
    const reopened = new DocumentBlobStore({
      directory: tempDir,
      projectId,
      maxBytes: 10 * 1024 * 1024,
    });

    const inspectedReopened = reopened.inspect('doc-001');
    assert.deepEqual(inspectedReopened, putResult);

    const readReopened = reopened.read({
      id: 'doc-001',
      hash: putResult.hash,
      policyHash,
    });
    assert.equal(Buffer.compare(readReopened, rawBytes), 0);

    reopened.close();
  } finally {
    cleanTempDir(tempDir);
  }
});

test('2. >4MiB synthetic bytes with configurable maxBytes cap enforcement', (t) => {
  const tempDir = createTempDir();
  const projectId = 'proj-large';
  const policyHash = 'b'.repeat(64);
  const largeBytes = crypto.randomBytes(5 * 1024 * 1024); // 5 MiB > 4 MiB

  try {
    // Should fail when maxBytes cap is lower than payload
    const smallStore = new DocumentBlobStore({
      directory: tempDir,
      projectId,
      maxBytes: 4 * 1024 * 1024, // 4 MiB cap
    });

    assert.throws(
      () => {
        smallStore.put({
          id: 'large-doc',
          name: 'large.bin',
          bytes: largeBytes,
          policyHash,
        });
      },
      /exceeds maxBytes limit/
    );
    smallStore.close();

    // Succeed when maxBytes cap is configured large enough
    const bigStore = new DocumentBlobStore({
      directory: tempDir,
      projectId,
      maxBytes: 8 * 1024 * 1024,
    });

    const putRes = bigStore.put({
      id: 'large-doc',
      name: 'large.bin',
      bytes: largeBytes,
      policyHash,
    });
    assert.equal(putRes.byteLength, 5 * 1024 * 1024);

    const readBack = bigStore.read({
      id: 'large-doc',
      hash: putRes.hash,
      policyHash,
    });
    assert.equal(readBack.length, 5 * 1024 * 1024);
    assert.equal(sha256(readBack), putRes.hash);

    bigStore.close();
  } finally {
    cleanTempDir(tempDir);
  }
});

test('3. Same ID collision fails closed with different bytes/name/policy', (t) => {
  const tempDir = createTempDir();
  const policyHash1 = 'c'.repeat(64);
  const policyHash2 = 'd'.repeat(64);

  try {
    const store = new DocumentBlobStore({
      directory: tempDir,
      projectId: 'proj-collision',
      maxBytes: 1024 * 1024,
    });

    store.put({
      id: 'doc-collision',
      name: 'original.bin',
      bytes: Buffer.from('hello-original'),
      policyHash: policyHash1,
    });

    // Same ID, different bytes
    assert.throws(
      () => {
        store.put({
          id: 'doc-collision',
          name: 'original.bin',
          bytes: Buffer.from('hello-changed'),
          policyHash: policyHash1,
        });
      },
      /collision/i
    );

    // Same ID, different name
    assert.throws(
      () => {
        store.put({
          id: 'doc-collision',
          name: 'renamed.bin',
          bytes: Buffer.from('hello-original'),
          policyHash: policyHash1,
        });
      },
      /collision/i
    );

    // Same ID, different policyHash
    assert.throws(
      () => {
        store.put({
          id: 'doc-collision',
          name: 'original.bin',
          bytes: Buffer.from('hello-original'),
          policyHash: policyHash2,
        });
      },
      /collision/i
    );

    store.close();
  } finally {
    cleanTempDir(tempDir);
  }
});

test('4. Cross-project directory reopen rejection', (t) => {
  const tempDir = createTempDir();

  try {
    const store1 = new DocumentBlobStore({
      directory: tempDir,
      projectId: 'project-first',
      maxBytes: 1024 * 1024,
    });
    store1.close();

    // Reopen with different projectId
    assert.throws(
      () => {
        new DocumentBlobStore({
          directory: tempDir,
          projectId: 'project-second',
          maxBytes: 1024 * 1024,
        });
      },
      /Project ID mismatch/
    );
  } finally {
    cleanTempDir(tempDir);
  }
});

test('5. Input validation: oversize, invalid IDs, names, control chars, policyHash', (t) => {
  const tempDir = createTempDir();

  try {
    const store = new DocumentBlobStore({
      directory: tempDir,
      projectId: 'valid-project',
      maxBytes: 1000,
    });

    // Invalid projectId
    assert.throws(() => new DocumentBlobStore({ directory: tempDir, projectId: '', maxBytes: 1000 }));
    assert.throws(() => new DocumentBlobStore({ directory: tempDir, projectId: 'a'.repeat(80), maxBytes: 1000 }));
    assert.throws(() => new DocumentBlobStore({ directory: tempDir, projectId: 'proj!bad', maxBytes: 1000 }));

    const validPolicy = 'e'.repeat(64);

    // Invalid ID: too long, control chars, slashes, dot navigation
    assert.throws(() => store.put({ id: 'x'.repeat(121), name: 'ok.txt', bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: '.', name: 'ok.txt', bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: '..', name: 'ok.txt', bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: 'bad/id', name: 'ok.txt', bytes: Buffer.from('a'), policyHash: validPolicy }));

    // Invalid name: slashes, ASCII controls, C1 controls, too long, empty
    assert.throws(() => store.put({ id: 'id1', name: '', bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: 'id1', name: 'a'.repeat(241), bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: 'id1', name: 'sub/dir.txt', bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: 'id1', name: 'sub\\dir.txt', bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: 'id1', name: 'line\nbreak', bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: 'id1', name: 'null\x00byte', bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: 'id1', name: 'c1\u0085ctrl.pdf', bytes: Buffer.from('a'), policyHash: validPolicy }));
    assert.throws(() => store.put({ id: 'id1', name: 'c1\u009Fctrl.pdf', bytes: Buffer.from('a'), policyHash: validPolicy }));

    // Reject non-Buffer bytes (enforce Buffer ABI strictly)
    assert.throws(() => store.put({ id: 'id1', name: 'file.txt', bytes: new Uint8Array([1, 2, 3]), policyHash: validPolicy }));

    // Invalid policyHash
    assert.throws(() => store.put({ id: 'id1', name: 'file.txt', bytes: Buffer.from('a'), policyHash: 'bad' }));
    assert.throws(() => store.put({ id: 'id1', name: 'file.txt', bytes: Buffer.from('a'), policyHash: 'E'.repeat(64) })); // uppercase hex

    store.close();
  } finally {
    cleanTempDir(tempDir);
  }
});

test('6. Withdrawal: idempotency, conflict rejection, byte read blocking, raw bytes retention, no re-inclusion', (t) => {
  const tempDir = createTempDir();
  const policyHash = 'f'.repeat(64);
  const rawBytes = Buffer.from('content-to-withdraw');

  try {
    const store = new DocumentBlobStore({
      directory: tempDir,
      projectId: 'proj-withdraw',
      maxBytes: 1024 * 1024,
    });

    const meta = store.put({
      id: 'withdraw-doc',
      name: 'doc.txt',
      bytes: rawBytes,
      policyHash,
    });

    // Withdraw with reason
    const withdrawnMeta = store.withdraw({
      id: 'withdraw-doc',
      hash: meta.hash,
      policyHash,
      evidence: 'Legal takedown request #101',
    });
    assert.equal(withdrawnMeta.status, 'withdrawn');

    // Idempotent withdrawal with exact same evidence
    const reWithdrawn = store.withdraw({
      id: 'withdraw-doc',
      hash: meta.hash,
      policyHash,
      evidence: 'Legal takedown request #101',
    });
    assert.equal(reWithdrawn.status, 'withdrawn');

    // Conflicting withdrawal evidence rejected
    assert.throws(
      () => {
        store.withdraw({
          id: 'withdraw-doc',
          hash: meta.hash,
          policyHash,
          evidence: 'Different reason #202',
        });
      },
      /conflicting withdrawal rejected/
    );

    // Read bytes blocked
    assert.throws(
      () => {
        store.read({
          id: 'withdraw-doc',
          hash: meta.hash,
          policyHash,
        });
      },
      /reading bytes is forbidden/
    );

    // Raw bytes still retained on disk (not deleted)
    const filePath = path.join(tempDir, 'blobs', sha256(Buffer.from('withdraw-doc')) + '.bin');
    assert.equal(fs.existsSync(filePath), true);
    assert.equal(Buffer.compare(fs.readFileSync(filePath), rawBytes), 0);

    // Re-put or re-include fails
    assert.throws(
      () => {
        store.put({
          id: 'withdraw-doc',
          name: 'doc.txt',
          bytes: rawBytes,
          policyHash,
        });
      },
      /is withdrawn; cannot be overwritten, re-included or re-put/
    );

    store.close();
  } finally {
    cleanTempDir(tempDir);
  }
});

test('7. Blob integrity: corrupted, truncated, symlink, or extra hardlink rejected on read', async (t) => {
  const tempDir = createTempDir();
  const policyHash = '0'.repeat(64);
  const rawBytes = Buffer.from('secure-binary-payload-data');

  try {
    const store = new DocumentBlobStore({
      directory: tempDir,
      projectId: 'proj-tamper',
      maxBytes: 1024 * 1024,
    });

    const meta = store.put({
      id: 'doc-tamper',
      name: 'file.bin',
      bytes: rawBytes,
      policyHash,
    });

    const filePath = path.join(tempDir, 'blobs', sha256(Buffer.from('doc-tamper')) + '.bin');

    // Truncation
    fs.writeFileSync(filePath, rawBytes.subarray(0, 10));
    assert.throws(() => store.read({ id: 'doc-tamper', hash: meta.hash, policyHash }), /size \d+ does not match/);

    // Corruption
    const corrupted = Buffer.from(rawBytes);
    corrupted[0] = corrupted[0] ^ 0xff;
    fs.writeFileSync(filePath, corrupted);
    assert.throws(() => store.read({ id: 'doc-tamper', hash: meta.hash, policyHash }), /hash .* does not match/);

    // Restore intact bytes
    fs.writeFileSync(filePath, rawBytes);

    // Hardlink test (if supported by FS)
    const hardlinkPath = path.join(tempDir, 'doc-hardlink.bin');
    await t.test('extra hardlink is rejected', sub => {
      try { fs.linkSync(filePath, hardlinkPath); }
      catch (error) {
        if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) {
          sub.skip('Filesystem denied hardlink creation: ' + error.code); return;
        }
        throw error;
      }
      try {
      assert.throws(
        () => store.read({ id: 'doc-tamper', hash: meta.hash, policyHash }),
        /hard links/
      );
      } finally { fs.unlinkSync(hardlinkPath); }
    });

    // Symlink substitution test
    fs.unlinkSync(filePath);
    const outsideTarget = path.join(tempDir, 'outside.bin');
    fs.writeFileSync(outsideTarget, rawBytes);
    await t.test('symlink substitution is rejected', sub => {
      try { fs.symlinkSync(outsideTarget, filePath); }
      catch (error) {
        if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) {
          sub.skip('Filesystem denied symlink creation: ' + error.code); return;
        }
        throw error;
      }
      assert.throws(
        () => store.read({ id: 'doc-tamper', hash: meta.hash, policyHash }),
        /symbolic link/
      );
    });

    store.close();
  } finally {
    cleanTempDir(tempDir);
  }
});

test('8. Crash recovery semantics: intact orphan succeeds, partial/corrupted orphan fails closed', (t) => {
  const tempDir = createTempDir();
  const policyHash = '1'.repeat(64);
  const intactBytes = Buffer.from('simulated-crash-intact-bytes');
  const differentBytes = Buffer.from('simulated-crash-different-bytes');

  try {
    const store = new DocumentBlobStore({
      directory: tempDir,
      projectId: 'proj-crash',
      maxBytes: 1024 * 1024,
    });

    // Simulate crash before SQLite insert: file exists on disk, but no row in SQLite
    const orphanIntactPath = path.join(tempDir, 'blobs', sha256(Buffer.from('orphan-intact')) + '.bin');
    fs.writeFileSync(orphanIntactPath, intactBytes);

    // Put with matching bytes should detect intact orphan and recover safely
    const recovered = store.put({
      id: 'orphan-intact',
      name: 'recovered.bin',
      bytes: intactBytes,
      policyHash,
    });
    assert.equal(recovered.status, 'included');
    assert.equal(recovered.hash, sha256(intactBytes));

    // Simulate partial/corrupted/mismatched orphan
    const orphanCorruptPath = path.join(tempDir, 'blobs', sha256(Buffer.from('orphan-corrupt')) + '.bin');
    fs.writeFileSync(orphanCorruptPath, Buffer.from('partial-truncated'));

    // Attempting to put different bytes under orphan-corrupt must fail closed without overwriting
    assert.throws(
      () => {
        store.put({
          id: 'orphan-corrupt',
          name: 'corrupt.bin',
          bytes: differentBytes,
          policyHash,
        });
      },
      /Orphan binary found on disk .* Failing closed without modifying disk/
    );

    // Verify orphan file was untouched on disk
    assert.equal(fs.readFileSync(orphanCorruptPath).toString(), 'partial-truncated');

    store.close();
  } finally {
    cleanTempDir(tempDir);
  }
});

test('9. Reopening with lower maxBytes enforces policy cap before reading prior larger blob', (t) => {
  const tempDir = createTempDir();
  const policyHash = '2'.repeat(64);
  const largeBytes = Buffer.alloc(64, 42);

  try {
    const store1 = new DocumentBlobStore({
      directory: tempDir,
      projectId: 'proj-cap-enforce',
      maxBytes: 1024,
    });
    const meta = store1.put({
      id: 'doc-capped',
      name: 'capped.bin',
      bytes: largeBytes,
      policyHash,
    });
    store1.close();

    const storeConstrained = new DocumentBlobStore({
      directory: tempDir,
      projectId: 'proj-cap-enforce',
      maxBytes: 16,
    });

    assert.throws(
      () => storeConstrained.read({ id: 'doc-capped', hash: meta.hash, policyHash }),
      /exceeds current store maxBytes policy limit/
    );

    storeConstrained.close();
  } finally {
    cleanTempDir(tempDir);
  }
});

test('10. Windows reserved device names and aliasing mapped safely without OS collision', (t) => {
  const tempDir = createTempDir();
  const policyHash = '3'.repeat(64);
  const sampleBytes = Buffer.from('device-safe-bytes');

  try {
    const store = new DocumentBlobStore({
      directory: tempDir,
      projectId: 'proj-device-names',
      maxBytes: 1024,
    });

    // ID 'CON' is a Windows reserved name, should map safely to device_<hash>.bin without error
    const metaCon = store.put({
      id: 'CON',
      name: 'safe-con.bin',
      bytes: sampleBytes,
      policyHash,
    });
    assert.equal(metaCon.id, 'CON');

    const readCon = store.read({
      id: 'CON',
      hash: metaCon.hash,
      policyHash,
    });
    assert.equal(Buffer.compare(readCon, sampleBytes), 0);

    store.close();
  } finally {
    cleanTempDir(tempDir);
  }
});

