export type Replacement = { find: string; replace: string };

/** Exact replacements, all matched against the original text: each `find` must occur exactly once, and the matches
 * must not overlap. No fuzzy match and no chained edits. */
export function applyReplacements(original: string, edits: Replacement[], path: string): string {
  if (!Array.isArray(edits) || !edits.length || edits.length > 128) throw Error('invalid-edits');
  const ranges = edits.map((edit, index) => {
    if (!edit || typeof edit.find !== 'string' || !edit.find || typeof edit.replace !== 'string' ||
      edit.find.includes('\0') || edit.replace.includes('\0')) throw Error('invalid-edit');
    if (edit.find === edit.replace) throw Error(`edit-no-change: edit ${index + 1} for ${path} has the same find and replace text`);
    const start = original.indexOf(edit.find);
    if (start < 0) throw Error(`edit-find-not-found: edit ${index + 1}: the find text does not occur in ${path}; read the file again and copy the text exactly, including line breaks`);
    let count = 0;
    for (let at = start; at !== -1 && count < 3; at = original.indexOf(edit.find, at + 1)) count++;
    if (count > 1) throw Error(`edit-find-not-unique: edit ${index + 1}: the find text occurs more than once in ${path}; include more surrounding text`);
    return { start, end: start + edit.find.length, replacement: edit.replace, index };
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++)
    if (ranges[i]!.start < ranges[i - 1]!.end) throw Error(`edits-overlap: edits ${ranges[i - 1]!.index + 1} and ${ranges[i]!.index + 1} for ${path} overlap`);
  let end = 0;
  const parts: string[] = [];
  for (const range of ranges) { parts.push(original.slice(end, range.start), range.replacement); end = range.end; }
  parts.push(original.slice(end));
  const result = parts.join('');
  if (Buffer.byteLength(result) > 1024 * 1024) throw Error('workspace-file-too-large');
  return result;
}
