/**
 * The pure parser of a WhatsApp chat export text (32-SS3, Milestone 915, PD-197 importer 4). No file, network or database: text in, messages out.
 *
 * **Two line families.** Android writes `12/03/2024, 14:05 - Alice: hello`; iOS writes `[12/03/2024, 14:05:33] Alice: hello` (and puts a left-to-right mark in front of its media and system lines).
 * Both come with a locale's date order, separators (`/`, `.`, `-`), a two or four digit year, a 12 or 24 hour clock with or without seconds and an `AM`/`PM` marker (a narrow no-break space may precede
 * it). A line that does not start with a date and time continues the previous message, so a multi-line message stays one message.
 *
 * **Day and month are decided from the data.** The export never says which is which. Every candidate order (day first, month first) is tried over the whole chat: a day above 12 in either position
 * settles it (an impossible month is an invalid date), and when both orders are valid everywhere the one that keeps the messages in chronological order wins (a chat is written in time order, so the wrong
 * order produces jumps). When even that cannot decide, a 12 hour clock suggests month first and anything else day first, and the result is flagged `guessed`. A year first (`2024-03-12`) needs no guess.
 *
 * Times have no zone: a message's `at` is the written local time as `YYYY-MM-DDTHH:MM:SS`.
 */
export interface WaMessage {
  /** `YYYY-MM-DDTHH:MM:SS` (the written local time), or null when the line's date is invalid in the chosen order. */
  at: string | null;
  /** The timestamp exactly as written, for the idempotency key (stable whatever order was chosen). */
  stamp: string;
  sender: string | null;
  /** The message's lines (a multi-line message has several), invisible direction marks removed. */
  lines: string[];
  system: boolean;
}

export interface WaChat {
  messages: WaMessage[];
  /** True when day and month could not be told apart from the data. */
  guessed: boolean;
  order: 'dmy' | 'mdy' | 'ymd';
}

const INVISIBLE = /[\u200e\u200f\u202a-\u202e\ufeff]/g;
const LEADING_INVISIBLE = /^[\u200e\u200f\u202a-\u202e\ufeff]+/;
const DATE = String.raw`(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})`;
const TIME = String.raw`(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:[\s  ]*([AaPp])\.?[\s  ]?[Mm]\.?)?`;
/** `[date, time] rest` (iOS) or `date, time - rest` (Android). The two forms fill different groups. */
const HEADER = new RegExp(String.raw`^(?:\[${DATE},?\s+${TIME}\]\s?|${DATE},?\s+${TIME}\s+[-–—]\s+)(.*)$`, 's');

interface RawLine {
  d: [number, number, number];
  yearDigits: [number, number, number];
  time: { h: number; m: number; s: number; meridiem: 'a' | 'p' | null };
  stamp: string;
  rest: string;
  lines: string[];
}

/** The text a system message starts with on iOS, where it has the chat or sender name in front (marked by a left-to-right mark). */
const SYSTEM_TEXT = /(?:joined using this group's invite link|\bjoined\b|\bleft\b|\bwas added\b|\bwere added\b|\bcreated group\b|changed the subject|changed this group's|changed the group|changed their phone number|security code changed|deleted this group's icon|\bremoved\b)/i;
const ENCRYPTION_NOTICE = /messages (?:and calls )?(?:are|is) end-to-end encrypted/i;

const isValidDate = (y: number, m: number, d: number): boolean => {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

const fullYear = (value: number, digits: number): number => (digits <= 2 ? 2000 + value : value);

function clock(time: RawLine['time']): { h: number; m: number; s: number } | null {
  let { h } = time;
  if (time.meridiem !== null) {
    if (h < 1 || h > 12) return null;
    if (time.meridiem === 'p' && h < 12) h += 12;
    if (time.meridiem === 'a' && h === 12) h = 0;
  }
  return h > 23 || time.m > 59 || time.s > 59 ? null : { h, m: time.m, s: time.s };
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

function stampOf(order: WaChat['order'], line: RawLine): { at: string; ms: number } | null {
  const [a, b, c] = line.d;
  const [da, , dc] = line.yearDigits;
  let y: number;
  let m: number;
  let d: number;
  if (order === 'ymd') { y = fullYear(a, da); m = b; d = c; } else if (order === 'dmy') { y = fullYear(c, dc); m = b; d = a; } else { y = fullYear(c, dc); m = a; d = b; }
  const t = clock(line.time);
  if (t === null || !isValidDate(y, m, d)) return null;
  return { at: `${pad(y, 4)}-${pad(m)}-${pad(d)}T${pad(t.h)}:${pad(t.m)}:${pad(t.s)}`, ms: Date.UTC(y, m - 1, d, t.h, t.m, t.s) };
}

function rawLines(text: string): RawLine[] {
  const out: RawLine[] = [];
  for (const source of text.replace(/\r\n?/g, '\n').split('\n')) {
    const match = HEADER.exec(source.replace(LEADING_INVISIBLE, ''));
    if (match === null) {
      const last = out[out.length - 1];
      if (last !== undefined) last.lines.push(source.replace(INVISIBLE, ''));
      continue;
    }
    // The iOS form fills groups 1 to 7, the Android form 8 to 14; the rest is group 15.
    const g = match[1] !== undefined ? match.slice(1, 8) : match.slice(8, 15);
    const rest = match[15] ?? '';
    const meridiem = g[6] === undefined ? null : (g[6].toLowerCase() === 'a' ? 'a' : 'p');
    const whole = match[0].slice(0, match[0].length - rest.length);
    out.push({
      d: [Number(g[0]), Number(g[1]), Number(g[2])],
      yearDigits: [(g[0] ?? '').length, (g[1] ?? '').length, (g[2] ?? '').length],
      time: { h: Number(g[3]), m: Number(g[4]), s: g[5] === undefined ? 0 : Number(g[5]), meridiem },
      stamp: whole.replace(/[\s  ]+/g, ' ').trim(),
      rest,
      lines: [],
    });
  }
  return out;
}

/** Splits `Sender: text`. A system line has no sender; a sender never contains a quote or is long (a system line that quotes a name or a subject is not split). */
function splitSender(rest: string): { sender: string | null; text: string } {
  const at = rest.indexOf(': ');
  if (at <= 0 || at > 80) return { sender: null, text: rest };
  const sender = rest.slice(0, at).trim();
  if (sender.length === 0 || /["“”]/.test(sender)) return { sender: null, text: rest };
  return { sender, text: rest.slice(at + 2) };
}

/** `null` when the text holds no chat line at all. */
export function parseWhatsAppChat(text: string): WaChat | null {
  const raw = rawLines(text);
  if (raw.length === 0) return null;

  const ymd = raw.every((line) => line.yearDigits[0] === 4);
  let order: WaChat['order'];
  let guessed = false;
  if (ymd) {
    order = 'ymd';
  } else {
    const violations = (candidate: 'dmy' | 'mdy'): number => {
      let bad = 0;
      let previous = Number.NEGATIVE_INFINITY;
      for (const line of raw) {
        const stamp = stampOf(candidate, line);
        if (stamp === null) { bad += 1000; continue; }
        if (stamp.ms < previous) bad += 1;
        previous = stamp.ms;
      }
      return bad;
    };
    const dmy = violations('dmy');
    const mdy = violations('mdy');
    if (dmy !== mdy) {
      order = dmy < mdy ? 'dmy' : 'mdy';
      // A decision made only by the order of messages is still a decision from the data, unless every date was valid both ways and the difference is a single jump.
      guessed = Math.abs(dmy - mdy) < 2 && !raw.some((line) => line.d[0] > 12 || line.d[1] > 12);
    } else {
      order = raw.some((line) => line.time.meridiem !== null) ? 'mdy' : 'dmy';
      guessed = !raw.some((line) => line.d[0] > 12 || line.d[1] > 12);
    }
  }

  const messages: WaMessage[] = [];
  for (const line of raw) {
    const stamp = stampOf(order, line);
    const split = splitSender(line.rest);
    // iOS marks its system and media lines with an invisible mark after the sender; those are recognised by their wording.
    const marked = split.sender !== null && /^[\u200e\u200f]/.test(split.text);
    const first = split.text.replace(INVISIBLE, '');
    const system = split.sender === null || ENCRYPTION_NOTICE.test(first) || (marked && SYSTEM_TEXT.test(first));
    const lines = [first, ...line.lines];
    // The trailing empty lines a chat export leaves between messages are not part of a message.
    while (lines.length > 1 && lines[lines.length - 1]!.trim().length === 0) lines.pop();
    messages.push({ at: stamp?.at ?? null, stamp: line.stamp, sender: system ? null : split.sender, lines, system });
  }
  return { messages, guessed, order };
}

/** True for the end-to-end encryption notice every export starts with (dropped from the note). */
export const isEncryptionNotice = (message: WaMessage): boolean => message.system && ENCRYPTION_NOTICE.test(message.lines.join(' '));
