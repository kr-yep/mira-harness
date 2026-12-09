import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';

export interface DecodePolicy {
  maxBytes: number;
  allowedExtensions: string[];
}

export interface DecodedUploadInput {
  name: string;
  format: string;
  observedMediaType: string | null;
  bytes: Buffer;
  hash: string;
}
export interface DecodedTextInput extends DecodedUploadInput {text:string}

const EXTENSION_PATTERN = /^\.[a-z0-9]{1,12}$/;
const BASE64_CHAR_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F-\u009F]/;

function isPlainOrNullProtoObject(value: unknown): value is Record<PropertyKey, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateNoAccessors(obj: Record<PropertyKey, unknown>, errorCode: string): void {
  const descriptors = Object.getOwnPropertyDescriptors(obj);
  for (const key of Reflect.ownKeys(descriptors)) {
    const desc = descriptors[key as keyof typeof descriptors];
    if (desc && (typeof desc.get === 'function' || typeof desc.set === 'function')) {
      throw new Error(errorCode);
    }
  }
}

export function validateTextUploadPolicy(policy: unknown): asserts policy is DecodePolicy {
  if (!isPlainOrNullProtoObject(policy)) {
    throw new Error('invalid-input-file-policy');
  }

  validateNoAccessors(policy, 'invalid-input-file-policy');

  const ownKeys = Reflect.ownKeys(policy);
  if (ownKeys.length !== 2) {
    throw new Error('invalid-input-file-policy');
  }

  if (!ownKeys.includes('maxBytes') || !ownKeys.includes('allowedExtensions')) {
    throw new Error('invalid-input-file-policy');
  }

  const { maxBytes, allowedExtensions } = policy as unknown as DecodePolicy;

  if (
    typeof maxBytes !== 'number' ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0
  ) {
    throw new Error('invalid-input-file-policy');
  }

  if (
    !Array.isArray(allowedExtensions) ||
    allowedExtensions.length === 0
  ) {
    throw new Error('invalid-input-file-policy');
  }

  const seen = new Set<string>();
  for (const ext of allowedExtensions) {
    if (typeof ext !== 'string' || !EXTENSION_PATTERN.test(ext)) {
      throw new Error('invalid-input-file-policy');
    }
    if (seen.has(ext)) {
      throw new Error('invalid-input-file-policy');
    }
    seen.add(ext);
  }
}

function validateAndExtractExtension(name: unknown, allowedExtensions: string[]): { name: string; ext: string } {
  if (typeof name !== 'string') {
    throw new Error('invalid-input-file-name');
  }

  const len = name.length;
  if (len < 1 || len > 240) {
    throw new Error('invalid-input-file-name');
  }

  if (name.includes('/') || name.includes('\\')) {
    throw new Error('invalid-input-file-name');
  }

  if (CONTROL_CHAR_REGEX.test(name)) {
    throw new Error('invalid-input-file-name');
  }

  if (name === '.' || name === '..') {
    throw new Error('invalid-input-file-name');
  }

  const lastDot = name.lastIndexOf('.');
  if (lastDot === -1 || lastDot === name.length - 1) {
    throw new Error('unsupported-input-file-format');
  }

  const ext = name.slice(lastDot).toLowerCase();
  if (!allowedExtensions.includes(ext)) {
    throw new Error('unsupported-input-file-format');
  }

  return { name, ext };
}

function validateMediaType(mediaType: unknown): string | null {
  if (mediaType === undefined) {
    return null;
  }
  if (typeof mediaType !== 'string' || mediaType.length > 160) {
    throw new Error('invalid-input-file-media-type');
  }
  if (CONTROL_CHAR_REGEX.test(mediaType)) {
    throw new Error('invalid-input-file-media-type');
  }
  return mediaType;
}

function decodeStrictBase64(b64: unknown, maxBytes: number): Buffer {
  if (typeof b64 !== 'string') {
    throw new Error('invalid-input-file-base64');
  }

  const len = b64.length;
  if (len % 4 !== 0) {
    throw new Error('invalid-input-file-base64');
  }

  if (len === 0) {
    return Buffer.alloc(0);
  }

  if (!BASE64_CHAR_REGEX.test(b64)) {
    throw new Error('invalid-input-file-base64');
  }

  let padding = 0;
  if (b64.endsWith('==')) {
    padding = 2;
  } else if (b64.endsWith('=')) {
    padding = 1;
  }

  if (padding > 0 && b64.indexOf('=') < len - padding) {
    throw new Error('invalid-input-file-base64');
  }

  const expectedBytes = (len / 4) * 3 - padding;
  if (expectedBytes > maxBytes) {
    throw new Error('input-file-too-large');
  }

  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== expectedBytes) {
    throw new Error('invalid-input-file-base64');
  }

  if (buf.length > maxBytes) {
    throw new Error('input-file-too-large');
  }

  if (buf.toString('base64') !== b64) {
    throw new Error('invalid-input-file-base64');
  }

  return buf;
}

function decodeUtf8Text(buf: Buffer): string {
  if (buf.includes(0x00)) {
    throw new Error('input-file-not-utf8-text');
  }

  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return decoder.decode(buf);
  } catch {
    throw new Error('input-file-not-utf8-text');
  }
}

/** Transport validation only. A filename or media type does not validate a parser. */
export function decodeUploadEnvelope(input: unknown, policy: DecodePolicy): Omit<DecodedUploadInput,'hash'> {
  validateTextUploadPolicy(policy);

  if (!isPlainOrNullProtoObject(input)) {
    throw new Error('invalid-input-file-envelope');
  }

  validateNoAccessors(input, 'invalid-input-file-envelope');

  const ownKeys = Reflect.ownKeys(input);
  const hasName = ownKeys.includes('name');
  const hasData = ownKeys.includes('dataBase64');
  const hasMedia = ownKeys.includes('mediaType');

  if (!hasName || !hasData) {
    throw new Error('invalid-input-file-envelope');
  }

  const expectedKeyCount = hasMedia ? 3 : 2;
  if (ownKeys.length !== expectedKeyCount) {
    throw new Error('invalid-input-file-envelope');
  }

  for (const k of ownKeys) {
    if (typeof k !== 'string' || (k !== 'name' && k !== 'dataBase64' && k !== 'mediaType')) {
      throw new Error('invalid-input-file-envelope');
    }
  }

  const rawInput = input as Record<string, unknown>;
  const { name, ext } = validateAndExtractExtension(rawInput.name, policy.allowedExtensions);
  const observedMediaType = validateMediaType(rawInput.mediaType);
  const bytes = decodeStrictBase64(rawInput.dataBase64, policy.maxBytes);

  return {
    name,
    format: ext,
    observedMediaType,
    bytes
  };
}

export function decodeTextUpload(input:unknown,policy:DecodePolicy):DecodedTextInput;
export function decodeTextUpload(input:unknown,policy:DecodePolicy,includeText:false):DecodedUploadInput;
export function decodeTextUpload(input:unknown,policy:DecodePolicy,includeText=true):DecodedTextInput|DecodedUploadInput {
  const decoded=decodeUploadEnvelope(input,policy);
  const value={...decoded,hash:createHash('sha256').update(decoded.bytes).digest('hex')};
  if(!includeText){
    if(value.bytes.includes(0x00)||!isUtf8(value.bytes))throw new Error('input-file-not-utf8-text');
    return value;
  }
  return {name:value.name,format:value.format,observedMediaType:value.observedMediaType,
    bytes:value.bytes,text:decodeUtf8Text(value.bytes),hash:value.hash};
}
