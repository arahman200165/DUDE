import { createHash } from 'node:crypto';

/**
 * Message-ID handling for the mail pipeline (32-SS3, Milestone 905, PD-192): pure functions.
 *
 * A normalized id is the text between the angle brackets, trimmed and lower-cased (`<Abc@Example.COM>` and `abc@example.com` are one id: a gateway rewrites the case and the brackets
 * often enough that exact comparison would split a thread). An id with whitespace or control characters inside, or longer than `MESSAGE_ID_MAX`, is not an id.
 *
 * A thread is grouped by `References` and `In-Reply-To` only (PD-192): the key is the ROOT, the first id of `References` (RFC 5322 section 3.6.4 lists the thread's ids oldest first), else the
 * `In-Reply-To`, else the message's own id. The service also looks every id the message mentions up in what it already holds, so a reply whose chain lost its first id still joins the thread
 * (`relatedMessageIds`). The subject is never used to group: two unrelated "Hi" mails must stay two notes.
 */
export const MESSAGE_ID_MAX = 512;
const BRACKETED = /<([^<>]*)>/g;
const BAD_ID = /[\s\u0000-\u001f\u007f-\u009f]/;

/** The normalized id inside `raw` (the first `<...>` when it has brackets, else the whole trimmed text), or null when it is not a usable id. */
export function normalizeMessageId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const bracket = /<([^<>]*)>/.exec(raw);
  const inner = (bracket === null ? raw : bracket[1] ?? '').trim().toLowerCase();
  if (inner.length === 0 || inner.length > MESSAGE_ID_MAX || BAD_ID.test(inner)) return null;
  return inner;
}

/** Every usable id in a `References` or `In-Reply-To` value, normalized, in order, without duplicates. Bare tokens (no brackets) count when the value has none. */
export function parseMessageIdList(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  const found: string[] = [];
  const bracketed = Array.from(raw.matchAll(BRACKETED), (match) => normalizeMessageId(`<${match[1] ?? ''}>`));
  const candidates = bracketed.length > 0 ? bracketed : raw.split(/\s+/).map((token) => normalizeMessageId(token));
  for (const id of candidates) if (id !== null && !found.includes(id)) found.push(id);
  return found;
}

export interface ThreadFields {
  messageId: string | null;
  inReplyTo: string | null;
  references: readonly string[];
}

/** The ids this message mentions as its ancestors, root first: `References`, then the `In-Reply-To` when it is not already there. */
export function ancestorMessageIds(mail: ThreadFields): string[] {
  const ids = [...mail.references];
  if (mail.inReplyTo !== null && !ids.includes(mail.inReplyTo)) ids.push(mail.inReplyTo);
  return ids;
}

/** Every id the message names, its own included: what the service looks up to find the thread a message belongs to. */
export function relatedMessageIds(mail: ThreadFields): string[] {
  const ids = ancestorMessageIds(mail);
  if (mail.messageId !== null && !ids.includes(mail.messageId)) ids.push(mail.messageId);
  return ids;
}

/** The thread key of a message nothing else has claimed yet: the root id, else the in-reply-to, else its own id. Null only for a message with no id at all (the caller gives it a synthetic one). */
export function threadKeyOf(mail: ThreadFields): string | null {
  return ancestorMessageIds(mail)[0] ?? mail.messageId;
}

/** The id a message without a usable Message-ID gets: derived from its raw bytes, so a redelivery of the same bytes is the same message. Not a real address (`.invalid`, RFC 2606). */
export function syntheticMessageId(raw: Uint8Array): string {
  return `no-id-${createHash('sha256').update(raw).digest('hex').slice(0, 40)}@dude.invalid`;
}
