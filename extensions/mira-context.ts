import { getPackageDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { StringEnum } from '@earendil-works/pi-ai';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export default function (pi: ExtensionAPI) {
  const { createJiti } = createRequire(join(getPackageDir(), 'package.json'))('jiti');
  // Pi reload does not invalidate Node's native ESM cache. Use a fresh,
  // synchronous transform for this owned graph only. jiti.import() still
  // delegates .mjs to native import even with tryNative:false.
  const fresh = createJiti(import.meta.url, { tryNative: false, moduleCache: false, fsCache: false });
  const { registerContextExtension } = fresh('../src/pi/pi-context-extension.mjs');
  registerContextExtension(pi, { Type, StringEnum, sourceCompaction: true });
}
