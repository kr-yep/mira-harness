import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decodeTextUpload } from '../src/runtime/knowledge/input-file-format.ts';

const defaultPolicy = {
  maxBytes: 1024,
  allowedExtensions: ['.txt', '.md', '.json', '.csv', '.ts', '.py']
};

test('Chinese filename casing and exact hash verification', () => {
  const filename = '测试文档_DocV1.TXT';
  const content = '你好，世界！这是一段测试文本。';
  const buf = Buffer.from(content, 'utf-8');
  const b64 = buf.toString('base64');
  const expectedHash = createHash('sha256').update(buf).digest('hex');

  const result = decodeTextUpload({
    name: filename,
    dataBase64: b64
  }, defaultPolicy);

  assert.equal(result.name, filename);
  assert.equal(result.format, '.txt');
  assert.equal(result.observedMediaType, null);
  assert.deepEqual(result.bytes, buf);
  assert.equal(result.text, content);
  assert.equal(result.hash, expectedHash);
});

test('BOM and CRLF preserved unchanged in bytes and explicit text equality including U+FEFF', () => {
  const expectedText = '\uFEFFLine1\r\nLine2\r\n';
  const bomCrlfBuf = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('Line1\r\nLine2\r\n', 'utf-8')
  ]);
  const b64 = bomCrlfBuf.toString('base64');

  const result = decodeTextUpload({
    name: 'test-bom.txt',
    dataBase64: b64
  }, defaultPolicy);

  assert.deepEqual(result.bytes, bomCrlfBuf);
  assert.equal(result.text, expectedText);
  assert.equal(result.text.charCodeAt(0), 0xfeff);
  assert.equal(result.text.slice(1), 'Line1\r\nLine2\r\n');
});

test('Unicode UTF-8 with emoji byte size differing from string length', () => {
  const text = 'Emoji test: 🚀🎉🔥';
  const buf = Buffer.from(text, 'utf-8');
  assert.notEqual(buf.length, text.length);

  const result = decodeTextUpload({
    name: 'emoji.md',
    dataBase64: buf.toString('base64')
  }, defaultPolicy);

  assert.equal(result.text, text);
  assert.equal(result.bytes.length, buf.length);
  assert.equal(result.hash, createHash('sha256').update(buf).digest('hex'));
});

test('Empty text file handling', () => {
  const result = decodeTextUpload({
    name: 'empty.txt',
    dataBase64: ''
  }, defaultPolicy);

  assert.equal(result.name, 'empty.txt');
  assert.equal(result.bytes.length, 0);
  assert.equal(result.text, '');
  assert.equal(result.hash, createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
});

test('Browser mediaType: empty string retained exactly, false MIME on .ts preserved', () => {
  const code = 'export const x: number = 42;\n';
  const resultFalseMime = decodeTextUpload({
    name: 'script.ts',
    dataBase64: Buffer.from(code, 'utf-8').toString('base64'),
    mediaType: 'video/mp2t'
  }, defaultPolicy);

  assert.equal(resultFalseMime.name, 'script.ts');
  assert.equal(resultFalseMime.format, '.ts');
  assert.equal(resultFalseMime.observedMediaType, 'video/mp2t');
  assert.equal(resultFalseMime.text, code);

  const resultEmptyMime = decodeTextUpload({
    name: 'empty-mime.txt',
    dataBase64: Buffer.from('hello', 'utf-8').toString('base64'),
    mediaType: ''
  }, defaultPolicy);
  assert.equal(resultEmptyMime.observedMediaType, '');
});

test('Capacity boundary enforcement at exact maxBytes and one byte over', () => {
  const policy = { maxBytes: 5, allowedExtensions: ['.txt'] };
  const exactBuf = Buffer.from('hello', 'utf-8');
  const exactRes = decodeTextUpload({
    name: 'boundary.txt',
    dataBase64: exactBuf.toString('base64')
  }, policy);
  assert.equal(exactRes.bytes.length, 5);

  const overBuf = Buffer.from('hello!', 'utf-8');
  assert.throws(() => {
    decodeTextUpload({
      name: 'boundary.txt',
      dataBase64: overBuf.toString('base64')
    }, policy);
  }, { message: 'input-file-too-large' });
});

test('Refuse unsupported formats (PDF, Office, extensionless, dotfile)', () => {
  const dummyB64 = Buffer.from('dummy', 'utf-8').toString('base64');

  for (const name of ['document.pdf', 'sheet.xlsx', 'file_no_ext', '.gitignore', 'trailing.']) {
    assert.throws(() => {
      decodeTextUpload({ name, dataBase64: dummyB64 }, defaultPolicy);
    }, { message: 'unsupported-input-file-format' });
  }
});

test('Refuse invalid UTF-8 and NUL bytes', () => {
  const nulBuf = Buffer.from([0x68, 0x65, 0x00, 0x6c, 0x6f]);
  assert.throws(() => {
    decodeTextUpload({ name: 'nul.txt', dataBase64: nulBuf.toString('base64') }, defaultPolicy);
  }, { message: 'input-file-not-utf8-text' });

  const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x80]);
  assert.throws(() => {
    decodeTextUpload({ name: 'invalid.txt', dataBase64: invalidUtf8.toString('base64') }, defaultPolicy);
  }, { message: 'input-file-not-utf8-text' });
});

test('Refuse path traversal, slashes, CRLF, and control characters in filename', () => {
  const dummyB64 = Buffer.from('dummy', 'utf-8').toString('base64');
  const badNames = [
    '../test.txt',
    '..\\test.txt',
    'subdir/test.txt',
    'subdir\\test.txt',
    '.',
    '..',
    'test\r\n.txt',
    'test\n.txt',
    'test\x00.txt',
    'test\x1b.txt'
  ];

  for (const name of badNames) {
    assert.throws(() => {
      decodeTextUpload({ name, dataBase64: dummyB64 }, defaultPolicy);
    }, { message: 'invalid-input-file-name' });
  }
});

test('Envelope validation: null-prototype objects, reject unexpected prototype, extra keys, and symbol keys', () => {
  const dummyB64 = Buffer.from('dummy', 'utf-8').toString('base64');

  const nullProtoInput = Object.create(null);
  nullProtoInput.name = 'valid.txt';
  nullProtoInput.dataBase64 = dummyB64;
  const nullProtoRes = decodeTextUpload(nullProtoInput, defaultPolicy);
  assert.equal(nullProtoRes.name, 'valid.txt');

  const customProtoObj = Object.create({ inheritedProp: 'val' });
  customProtoObj.name = 'valid.txt';
  customProtoObj.dataBase64 = dummyB64;
  assert.throws(() => decodeTextUpload(customProtoObj, defaultPolicy), { message: 'invalid-input-file-envelope' });

  assert.throws(() => decodeTextUpload(null, defaultPolicy), { message: 'invalid-input-file-envelope' });
  assert.throws(() => decodeTextUpload([], defaultPolicy), { message: 'invalid-input-file-envelope' });
  assert.throws(() => decodeTextUpload('string', defaultPolicy), { message: 'invalid-input-file-envelope' });

  assert.throws(() => {
    decodeTextUpload({
      name: 'valid.txt',
      dataBase64: dummyB64,
      secretApiKey: 'sk-12345'
    }, defaultPolicy);
  }, { message: 'invalid-input-file-envelope' });

  const symbolKeyObj = {
    name: 'valid.txt',
    dataBase64: dummyB64,
    [Symbol('secret')]: 'leak'
  };
  assert.throws(() => decodeTextUpload(symbolKeyObj, defaultPolicy), { message: 'invalid-input-file-envelope' });
});

test('Reject accessor getter/setter properties on input and policy before evaluation to prevent secret leaks', () => {
  let inputGetterRan = false;
  const evilInput = {
    name: 'test.txt',
    get dataBase64() {
      inputGetterRan = true;
      throw new Error('SECRET_INPUT_KEY_LEAK');
    }
  };

  assert.throws(() => {
    decodeTextUpload(evilInput, defaultPolicy);
  }, { message: 'invalid-input-file-envelope' });
  assert.equal(inputGetterRan, false);

  let policyGetterRan = false;
  const evilPolicy = {
    allowedExtensions: ['.txt'],
    get maxBytes() {
      policyGetterRan = true;
      throw new Error('SECRET_POLICY_LEAK');
    }
  };

  assert.throws(() => {
    decodeTextUpload({
      name: 'test.txt',
      dataBase64: Buffer.from('hello').toString('base64')
    }, evilPolicy);
  }, { message: 'invalid-input-file-policy' });
  assert.equal(policyGetterRan, false);
});

test('Strict canonical RFC4648 Base64 rejects malformed, url-safe, unpadded, and pad-bit garbage', () => {
  const invalidBase64List = [
    'a',
    'ab',
    'abc',
    'abcd!',
    'ab==',
    '==abcd',
    'ab=c',
    'ab c==',
    'ab\r\ncd==',
    'a-b_',
    'ZE=='
  ];

  for (const b64 of invalidBase64List) {
    assert.throws(() => {
      decodeTextUpload({
        name: 'test.txt',
        dataBase64: b64
      }, defaultPolicy);
    }, { message: 'invalid-input-file-base64' });
  }
});

test('Refuse invalid policies: symbol keys, extra keys, non-integers, duplicate/uppercase extensions, empty array', () => {
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, null), { message: 'invalid-input-file-policy' });
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, { maxBytes: -1, allowedExtensions: ['.txt'] }), { message: 'invalid-input-file-policy' });
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, { maxBytes: 1.5, allowedExtensions: ['.txt'] }), { message: 'invalid-input-file-policy' });
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, { maxBytes: 100, allowedExtensions: [] }), { message: 'invalid-input-file-policy' });
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, { maxBytes: 100, allowedExtensions: ['.txt', '.TXT'] }), { message: 'invalid-input-file-policy' });
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, { maxBytes: 100, allowedExtensions: ['.txt', '.txt'] }), { message: 'invalid-input-file-policy' });
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, { maxBytes: 100, allowedExtensions: ['txt'] }), { message: 'invalid-input-file-policy' });
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, { maxBytes: 100, allowedExtensions: ['.verylongextension13'] }), { message: 'invalid-input-file-policy' });
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, { maxBytes: 100, allowedExtensions: ['.txt'], extra: true }), { message: 'invalid-input-file-policy' });

  const symPolicy = { maxBytes: 100, allowedExtensions: ['.txt'], [Symbol('sym')]: 123 };
  assert.throws(() => decodeTextUpload({ name: 'a.txt', dataBase64: '' }, symPolicy), { message: 'invalid-input-file-policy' });
});

test('Error messages never disclose secret filenames, contents, or credentials', () => {
  const secretFile = 'SECRET_KEY_PATH_admin.credential';
  const secretContent = 'SUPER_SECRET_TOKEN_9999';
  const secretMedia = 'application/x-secret-auth; secret=xyz\n';

  try {
    decodeTextUpload({
      name: secretFile,
      dataBase64: Buffer.from(secretContent).toString('base64'),
      mediaType: secretMedia
    }, defaultPolicy);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.ok(!err.message.includes(secretFile));
    assert.ok(!err.message.includes(secretContent));
    assert.ok(!err.message.includes(secretMedia));
    assert.match(err.message, /^[a-z0-9-]+$/);
  }
});
