import { isAbsolute, extname } from 'node:path';
import { CHECK_TIMEOUT_CEILING_MS, type CheckProfile } from './verification-process.ts';

/**
 * Deterministic lifecycle hook executed on a temporary candidate workspace copy
 * before any write is committed, triggered only when at least one changed file
 * matches one of `extensions` (e.g. ['.ts', '.js', '.json']).
 */
export type WriteHookProfile = {
  id: string;
  extensions: string[];
  description: string;
  executable: string;
  args: string[];
  timeoutMs: number;
};

const MAX_WRITE_HOOKS = 16;
const MAX_EXTENSIONS_PER_HOOK = 16;

export function validateWriteHooks(hooks: readonly WriteHookProfile[] | undefined): WriteHookProfile[] {
  if (hooks === undefined) return [];
  if (!Array.isArray(hooks) || hooks.length > MAX_WRITE_HOOKS) throw Error('invalid-write-hook-profile');
  const seen = new Set<string>();
  return hooks.map((hook: WriteHookProfile): WriteHookProfile => {
    if (!hook || typeof hook !== 'object' || Array.isArray(hook)) throw Error('invalid-write-hook-profile');
    if (typeof hook.id !== 'string' || !/^[\w-]{1,80}$/.test(hook.id) || seen.has(hook.id)) {
      throw Error('invalid-write-hook-profile');
    }
    seen.add(hook.id);
    if (typeof hook.description !== 'string' || !hook.description.trim() || hook.description.length > 240) {
      throw Error('invalid-write-hook-profile');
    }
    if (typeof hook.executable !== 'string' || !isAbsolute(hook.executable) || hook.executable.includes('\0')) {
      throw Error('invalid-write-hook-profile');
    }
    if (!Array.isArray(hook.args) || hook.args.some((a: unknown) => typeof a !== 'string' || a.includes('\0'))) {
      throw Error('invalid-write-hook-profile');
    }
    if (!Number.isInteger(hook.timeoutMs) || hook.timeoutMs < 100 || hook.timeoutMs > CHECK_TIMEOUT_CEILING_MS) {
      throw Error('invalid-write-hook-profile');
    }
    if (!Array.isArray(hook.extensions) || !hook.extensions.length || hook.extensions.length > MAX_EXTENSIONS_PER_HOOK) {
      throw Error('invalid-write-hook-profile');
    }
    const normalizedExts: string[] = hook.extensions.map((ext: unknown) => {
      if (typeof ext !== 'string' || !/^\.[a-z0-9]{1,16}$/i.test(ext)) throw Error('invalid-write-hook-profile');
      return ext.toLowerCase();
    });
    return {
      id: hook.id,
      extensions: [...new Set(normalizedExts)],
      description: hook.description.trim(),
      executable: hook.executable,
      args: [...hook.args],
      timeoutMs: hook.timeoutMs,
    };
  });
}

export function matchingWriteHooks(hooks: readonly WriteHookProfile[], changedPaths: readonly string[]): CheckProfile[] {
  if (!hooks.length || !changedPaths.length) return [];
  const changedExts = new Set(changedPaths.map(p => extname(p).toLowerCase()).filter(Boolean));
  if (!changedExts.size) return [];
  return hooks
    .filter(hook => hook.extensions.some(ext => changedExts.has(ext)))
    .map(hook => ({
      id: `hook:${hook.id}`,
      description: hook.description,
      executable: hook.executable,
      args: [...hook.args],
      timeoutMs: hook.timeoutMs,
    }));
}
