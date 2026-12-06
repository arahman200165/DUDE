/**
 * A small line-level diff for comparing two versions of a note (PD-165). Pure and dependency-free: the Hub returns both texts and this plan, and a
 * client may recompute it from the texts. The common head and tail are trimmed first, then the middle is matched with a longest-common-subsequence
 * table; a middle too large for the table (over `DIFF_MAX_CELLS`) is reported as one removed run followed by one added run, and `approximate` says so.
 */
export type DiffOp = 'same' | 'add' | 'remove';

export interface DiffLine {
  op: DiffOp;
  text: string;
}

export interface LineDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
  /** The middle was too large to match line by line and is shown as a wholesale replacement. */
  approximate: boolean;
}

/** Most table cells (middle lines of A times middle lines of B) the matcher spends before it gives up on matching the middle. */
export const DIFF_MAX_CELLS = 4_000_000;

export function diffLines(before: string, after: string): LineDiff {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const lines: DiffLine[] = a.slice(0, head).map((text) => ({ op: 'same', text }));
  let approximate = false;
  if (midA.length === 0 || midB.length === 0 || midA.length * midB.length > DIFF_MAX_CELLS) {
    approximate = midA.length > 0 && midB.length > 0;
    for (const text of midA) lines.push({ op: 'remove', text });
    for (const text of midB) lines.push({ op: 'add', text });
  } else {
    const n = midA.length;
    const m = midB.length;
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i * width + j] = midA[i] === midB[j] ? (table[(i + 1) * width + j + 1] as number) + 1 : Math.max(table[(i + 1) * width + j] as number, table[i * width + j + 1] as number);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { lines.push({ op: 'same', text: midA[i] as string }); i += 1; j += 1; }
      else if ((table[(i + 1) * width + j] as number) >= (table[i * width + j + 1] as number)) { lines.push({ op: 'remove', text: midA[i] as string }); i += 1; }
      else { lines.push({ op: 'add', text: midB[j] as string }); j += 1; }
    }
    for (; i < n; i += 1) lines.push({ op: 'remove', text: midA[i] as string });
    for (; j < m; j += 1) lines.push({ op: 'add', text: midB[j] as string });
  }
  for (const text of a.slice(a.length - tail)) lines.push({ op: 'same', text });
  return { lines, added: lines.filter((l) => l.op === 'add').length, removed: lines.filter((l) => l.op === 'remove').length, approximate };
}
