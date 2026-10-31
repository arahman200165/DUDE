/**
 * Turns arbitrary user input into a safe FTS5 MATCH expression for the `unicode61` passage index (PD-168), or null when
 * the input has nothing searchable. Every term is quoted, so FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`), column filters
 * (`title:`), `^`, `-`, `+`, parentheses and `*` in the input are plain text, never syntax. A balanced `"quoted run"`
 * becomes a phrase; an unbalanced quote is ignored. Terms are implicitly ANDed. With `prefixLast` (the default) the final
 * bare term is a prefix match, unless the input ends in whitespace.
 */
export function toFtsQuery(input: string, options: { prefixLast?: boolean } = {}): string | null {
  const prefixLast = options.prefixLast !== false;
  const parts: Array<{ words: string[]; phrase: boolean }> = [];
  const pieces = input.split('"');
  const balanced = pieces.length % 2 === 1;
  pieces.forEach((piece, index) => {
    const words = piece.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
    if (words.length === 0) return;
    const quoted = balanced && index % 2 === 1;
    if (quoted) parts.push({ words, phrase: true });
    else for (const word of words) parts.push({ words: [word], phrase: false });
  });
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1];
  const prefix = prefixLast && !last.phrase && !/\s$/.test(input) && !input.endsWith('"');
  return parts.map((p, i) => `"${p.words.join(' ')}"${prefix && i === parts.length - 1 ? '*' : ''}`).join(' ');
}
