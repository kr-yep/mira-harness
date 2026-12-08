import { createHash } from 'node:crypto';
import type { Binding } from '../main/work-authority.ts';

/** Shape of rows stored by the retired stage/verify/publish tools (before 2026-11-30). Read-only: old conversations,
 * the owner's download list and status views still show them. A binary change kept only a pointer to its bytes. */
export type TextFileChange = { path: string; beforeHash: string | null; content: string; binary?: never };
export type BinaryFileChange = { path: string; beforeHash: string | null; binary: { sha256: string; byteLength: number; mimeType?: string }; content?: never };
export type FileChange = TextFileChange | BinaryFileChange;
export type PublicationPlan = { id: string; binding: Binding; root: string; changes: FileChange[] };
export type PublicationState = 'staged' | 'applying' | 'applied' | 'blocked' | 'discarded';
export type Publication = PublicationPlan & { state: PublicationState; evidence: string | null };

/** Content hash of an old stored change. */
export function storedChangeHash(change: FileChange): string {
  if (change.binary) return change.binary.sha256;
  return createHash('sha256').update(change.content, 'utf8').digest('hex');
}
