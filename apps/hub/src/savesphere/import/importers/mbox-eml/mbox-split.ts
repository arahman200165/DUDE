/**
 * The streaming mbox splitter of the mail importer (32-SS3, Milestone 915, PD-197). An mbox file is one text file holding many messages, each introduced by a `From ` separator line. This reads it as a stream of
 * byte chunks, line by line, and yields one message at a time, so a multi-gigabyte mailbox never sits in memory.
 *
 * - **Separator.** A line that starts with `From `, follows a blank line (or is the first line of the file) and looks like a separator (`From <sender> <date with a time>`: mbox writers all produce that
 *   shape, and a body line that merely starts with the word does not have a time in it). The separator itself is not part of the message; its date is returned as a fallback for a message without a `Date`
 *   header.
 * - **mboxo and mboxrd.** A body line that starts with `>`s followed by `From ` was escaped by the writer; one `>` is removed (the mboxrd rule, which also reads mboxo files, where only one level exists). Lines
 *   in a file that has no separator at all form one message (an eml file saved with an `mbox` name).
 * - **Caps.** A message over `messageMaxBytes` is NOT held: it is yielded as `{ oversize: true }` once its end is reached, and the bytes already collected are dropped, so one 4 GiB "message" costs no memory. A
 *   single line longer than the cap marks the message oversize as well. The count of messages is the caller's to cap (it stops asking).
 * - **Bytes, not text.** Lines keep their own terminators (`\n` or `\r\n`) and the message is the concatenation of its lines, so a message's bytes (and so its hash, its `.eml` attachment and its Message-ID
 *   fallback) are identical to the same message read from an `.eml` file. The blank line that precedes the next separator belongs to the separator and is removed.
 */
export type MboxPiece =
  | { oversize: false; raw: Buffer; separatorDate: string | null }
  | { oversize: true; separatorDate: string | null };

export interface MboxSplitLimits {
  messageMaxBytes: number;
}

const LF = 0x0a;
const FROM = Buffer.from('From ');
/** `From <sender> <something with a time>` (asctime and RFC 822 dates both match). */
const SEPARATOR = /^From \S+[ \t]+(.*\d{1,2}:\d{2}.*)$/;

const isBlank = (line: Buffer): boolean => line.length === 0 || (line.length === 1 && line[0] === LF) || (line.length === 2 && line[0] === 0x0d && line[1] === LF);

function startsWithFrom(line: Buffer): boolean {
  return line.length >= FROM.length && line.subarray(0, FROM.length).equals(FROM);
}

/** True for `>From `, `>>From ` ... (an escaped separator). */
function isEscapedFrom(line: Buffer): boolean {
  if (line[0] !== 0x3e) return false;
  let at = 0;
  while (line[at] === 0x3e) at += 1;
  return line.length >= at + FROM.length && line.subarray(at, at + FROM.length).equals(FROM);
}

function separatorDateOf(line: Buffer): string | null {
  const text = line.subarray(0, 400).toString('latin1').replace(/[\r\n]+$/, '');
  const match = SEPARATOR.exec(text);
  if (match === null) return null;
  const written = match[1] ?? '';
  // asctime has no zone: read it as UTC so the same file gives the same instant everywhere.
  const ms = Date.parse(/[+-]\d{4}\b|\b(?:UTC|GMT)\b/.test(written) ? written : `${written} UTC`);
  return Number.isNaN(ms) || ms < Date.UTC(1970, 0, 1) || ms > Date.UTC(2200, 0, 1) ? null : new Date(ms).toISOString();
}

const isSeparator = (line: Buffer): boolean => startsWithFrom(line) && SEPARATOR.test(line.subarray(0, 400).toString('latin1').replace(/[\r\n]+$/, ''));

export async function* splitMbox(chunks: AsyncIterable<Uint8Array>, limits: MboxSplitLimits): AsyncGenerator<MboxPiece, void, undefined> {
  let parts: Buffer[] = [];
  let size = 0;
  let oversize = false;
  let separatorDate: string | null = null;
  let hasLines = false;
  let prevBlank = true;
  let pending: Buffer[] = [];
  let pendingSize = 0;
  let pendingOverflow = false;

  const finish = (): MboxPiece | null => {
    const hadLines = hasLines;
    const date = separatorDate;
    const wasOversize = oversize;
    // The blank line before the next separator is the separator's.
    if (!wasOversize && parts.length > 0 && isBlank(parts[parts.length - 1]!)) {
      size -= parts[parts.length - 1]!.length;
      parts.pop();
    }
    const raw = wasOversize ? null : Buffer.concat(parts, size);
    parts = [];
    size = 0;
    oversize = false;
    hasLines = false;
    if (!hadLines) return null;
    if (wasOversize) return { oversize: true, separatorDate: date };
    if (raw === null || raw.length === 0 || raw.every((byte) => byte === 0x0a || byte === 0x0d)) return null;
    return { oversize: false, raw, separatorDate: date };
  };

  /** Handles one whole line (terminator included, except for the file's last line). Returns a finished message when the line was a separator. */
  const handle = (line: Buffer, overflow: boolean): MboxPiece | null => {
    if (!overflow && prevBlank && isSeparator(line)) {
      const done = finish();
      separatorDate = separatorDateOf(line);
      prevBlank = false;
      return done;
    }
    prevBlank = !overflow && isBlank(line);
    hasLines = true;
    if (overflow) { oversize = true; parts = []; size = 0; return null; }
    if (oversize) return null;
    const kept = isEscapedFrom(line) ? line.subarray(1) : line;
    size += kept.length;
    if (size > limits.messageMaxBytes) { oversize = true; parts = []; size = 0; return null; }
    parts.push(kept);
    return null;
  };

  for await (const chunk of chunks) {
    const buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    for (;;) {
      const nl = buffer.indexOf(LF, start);
      if (nl === -1) {
        if (start < buffer.length) {
          pendingSize += buffer.length - start;
          if (pendingSize > limits.messageMaxBytes) { pending = []; pendingOverflow = true; } else if (!pendingOverflow) pending.push(buffer.subarray(start));
        }
        break;
      }
      const piece = buffer.subarray(start, nl + 1);
      const overflow = pendingOverflow || pendingSize + piece.length > limits.messageMaxBytes;
      const line = pending.length === 0 ? piece : Buffer.concat([...pending, piece]);
      pending = [];
      pendingSize = 0;
      pendingOverflow = false;
      const done = handle(overflow ? Buffer.alloc(0) : line, overflow);
      if (done !== null) yield done;
      start = nl + 1;
    }
  }
  if (pending.length > 0 || pendingOverflow) {
    const last = handle(pendingOverflow ? Buffer.alloc(0) : Buffer.concat(pending), pendingOverflow);
    if (last !== null) yield last;
  }
  const tail = finish();
  if (tail !== null) yield tail;
}
