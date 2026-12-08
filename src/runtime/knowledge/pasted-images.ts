import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export type SupportedImageMime = 'image/png' | 'image/jpeg' | 'image/webp';
export type PastedImageRef = Readonly<{
  imageId: string;
  mimeType: SupportedImageMime;
  name: string;
}>;
export type ImageContentBlock = Readonly<{
  type: 'image';
  data: string;
  mimeType: SupportedImageMime;
}>;

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_STORE_BYTES = 128 * 1024 * 1024;

export function detectImageMime(bytes: Buffer): SupportedImageMime | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

const extFor = (mime: SupportedImageMime) => mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : 'webp';

export function validateImageRefs(value: unknown): PastedImageRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES_PER_MESSAGE) throw Error('invalid-pasted-images');
  const seen = new Set<string>();
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('invalid-pasted-images');
    const r = item as Record<string, unknown>;
    if (typeof r.imageId !== 'string' || !/^[a-f0-9]{64}$/.test(r.imageId) || seen.has(r.imageId) ||
      !['image/png', 'image/jpeg', 'image/webp'].includes(String(r.mimeType)) ||
      typeof r.name !== 'string' || !r.name.trim() || r.name.length > 160) {
      throw Error('invalid-pasted-images');
    }
    seen.add(r.imageId);
    return { imageId: r.imageId, mimeType: r.mimeType as SupportedImageMime, name: r.name.trim() };
  });
}

export class PastedImageStore {
  private readonly dir: string;
  constructor(directory: string) {
    this.dir = directory;
  }

  private totalStoredBytes(): number {
    if (!existsSync(this.dir)) return 0;
    let total = 0;
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      try { total += lstatSync(join(this.dir, entry.name)).size; } catch {}
    }
    return total;
  }

  private grantFile(conversationId: string, imageId: string): string {
    const key = createHash('sha256').update(conversationId + '\0' + imageId).digest('hex');
    return join(this.dir, `grant-${key}.ok`);
  }

  save(dataBase64: string, name: string, conversationId?: string): PastedImageRef & { bytes: number } {
    if (typeof dataBase64 !== 'string' || !dataBase64) throw Error('invalid-image-upload');
    if (dataBase64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 16) throw Error('pasted-image-too-large');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) throw Error('invalid-image-upload');
    const bytes = Buffer.from(dataBase64, 'base64');
    if (!bytes.length) throw Error('invalid-image-upload');
    if (bytes.length > MAX_IMAGE_BYTES) throw Error('pasted-image-too-large');
    const mimeType = detectImageMime(bytes);
    if (!mimeType) throw Error('unsupported-image-format');
    const imageId = createHash('sha256').update(bytes).digest('hex');
    const cleanName = (typeof name === 'string' && name.trim() ? name.trim() : `screenshot.${extFor(mimeType)}`).slice(0, 120);
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, `${imageId}.${extFor(mimeType)}`);
    const needsBlob = !existsSync(file);
    const gf = conversationId ? this.grantFile(conversationId, imageId) : undefined;
    const needsGrant = Boolean(gf && !existsSync(gf));
    const additionalBytes = (needsBlob ? bytes.length : 0) + (needsGrant ? 1 : 0);
    if (additionalBytes > 0 && this.totalStoredBytes() + additionalBytes > MAX_STORE_BYTES) {
      throw Error('pasted-image-storage-full');
    }
    if (needsBlob) {
      try { writeFileSync(file, bytes, { flag: 'wx' }); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    if (gf && needsGrant) {
      try { writeFileSync(gf, '1', { flag: 'wx' }); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    return { imageId, mimeType, name: cleanName, bytes: bytes.length };
  }

  has(ref: PastedImageRef): boolean {
    return existsSync(join(this.dir, `${ref.imageId}.${extFor(ref.mimeType)}`));
  }

  hasForConversation(conversationId: string, ref: PastedImageRef): boolean {
    return this.has(ref) && existsSync(this.grantFile(conversationId, ref.imageId));
  }

  load(refs: readonly PastedImageRef[]): ImageContentBlock[] {
    return refs.map(ref => {
      const file = join(this.dir, `${ref.imageId}.${extFor(ref.mimeType)}`);
      const bytes = readFileSync(file);
      if (createHash('sha256').update(bytes).digest('hex') !== ref.imageId) throw Error('pasted-image-corrupted');
      return { type: 'image' as const, data: bytes.toString('base64'), mimeType: ref.mimeType };
    });
  }

  private clientMetaPath(conversationId: string, clientRequestId: string): string {
    const key = createHash('sha256').update(conversationId + '\0' + clientRequestId).digest('hex');
    return join(this.dir, `client-${key}.json`);
  }

  bindClient(conversationId: string, clientRequestId: string, refs: readonly PastedImageRef[]): void {
    if (!refs.length) return;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.clientMetaPath(conversationId, clientRequestId), JSON.stringify(refs));
  }

  refsForClient(conversationId: string, clientRequestId: string): PastedImageRef[] {
    const meta = this.clientMetaPath(conversationId, clientRequestId);
    if (!existsSync(meta)) return [];
    return validateImageRefs(JSON.parse(readFileSync(meta, 'utf8')));
  }

  forClient(conversationId: string, clientRequestId: string): ImageContentBlock[] {
    const refs = this.refsForClient(conversationId, clientRequestId);
    return refs.length ? this.load(refs) : [];
  }

  bindRequest(requestId: string, refs: readonly PastedImageRef[]): void {
    if (!refs.length) return;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, `req-${requestId}.json`), JSON.stringify(refs));
  }

  refsForRequest(requestId: string): PastedImageRef[] {
    const meta = join(this.dir, `req-${requestId}.json`);
    if (!existsSync(meta)) return [];
    return validateImageRefs(JSON.parse(readFileSync(meta, 'utf8')));
  }

  forRequest(requestId: string): ImageContentBlock[] {
    const refs = this.refsForRequest(requestId);
    return refs.length ? this.load(refs) : [];
  }
}
