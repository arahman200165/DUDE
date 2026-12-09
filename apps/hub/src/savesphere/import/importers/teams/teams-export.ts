import { isRecord, textOf } from '../json-input.js';
import type { TeamsMessage } from './teams-render.js';

/**
 * The personal Teams data export (32-SS3, Milestone 918, PD-197 importer 5): Microsoft's account export for a personal account holds a `messages.json` with the conversation list. Its exact shape is not
 * published and has changed between exports, so the parse is TOLERANT: the conversation list is the `conversations` (or `Conversations`) array (or the root array), a conversation's messages are its
 * `MessageList` (or `messageList`, `messages`, `Messages`), a message's time is `originalarrivaltime` (any capitalisation) or `createdTime`, its text is `content` (HTML for `RichText/Html`, plain for
 * `Text`), its sender `from.user.displayName`, a `displayName`, or a `from` string that is a name (never a `8:live:` address). Call and membership events (`Event/Call`, `ThreadActivity/...`) are not chat
 * and are skipped. Everything is bounded and type-checked: a wrong type is an ordinary "not there", never an exception.
 */
export interface TeamsExportConversation {
  id: string;
  name: string | null;
  messages: TeamsMessage[];
  skipped: number;
}

const CONVERSATIONS_MAX = 5_000;
export const TEAMS_MESSAGES_PER_CONVERSATION_MAX = 200_000;
const CONTENT_MAX = 512 * 1024;

const pick = (record: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const key of keys) {
    if (record[key] !== undefined) return record[key];
    const lower = Object.keys(record).find((k) => k.toLowerCase() === key.toLowerCase());
    if (lower !== undefined) return record[lower];
  }
  return undefined;
};

export function isoOf(value: unknown): string | null {
  let ms: number;
  if (typeof value === 'number' && Number.isFinite(value)) ms = value > 1e11 ? value : value * 1000;
  else if (typeof value === 'string' && value.length > 0 && value.length <= 64) ms = Date.parse(value);
  else return null;
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  return year >= 1990 && year <= 2100 ? date.toISOString() : null;
}

/** A person's name from the shapes a sender takes; an address-like id (`8:orgid:...`, `https://...`) is not a name. */
function senderOf(message: Record<string, unknown>): string | null {
  const named = textOf(pick(message, 'displayName', 'fromDisplayName', 'imdisplayname'), 200);
  if (named !== null && named.trim().length > 0) return named.trim();
  const from = pick(message, 'from');
  if (isRecord(from)) {
    const user = isRecord(from['user']) ? from['user'] : from;
    const name = textOf(pick(user, 'displayName', 'name'), 200);
    if (name !== null && name.trim().length > 0) return name.trim();
  } else if (typeof from === 'string' && from.length > 0 && from.length <= 200 && !/^\d+:|^https?:|@/.test(from)) {
    return from.trim();
  }
  return null;
}

const isChatType = (type: string | null): boolean => type === null || /^(text|richtext)/i.test(type);

export function parseTeamsExport(root: unknown): TeamsExportConversation[] | null {
  let list: unknown;
  if (Array.isArray(root)) list = root;
  else if (isRecord(root)) list = pick(root, 'conversations');
  if (!Array.isArray(list)) return null;
  const out: TeamsExportConversation[] = [];
  for (const raw of list.slice(0, CONVERSATIONS_MAX)) {
    if (!isRecord(raw)) continue;
    const id = textOf(pick(raw, 'id', 'threadId', 'conversationId'), 512);
    const threadProperties = pick(raw, 'threadProperties');
    const name = textOf(pick(raw, 'displayName'), 200) ?? (isRecord(threadProperties) ? textOf(pick(threadProperties, 'topic'), 200) : null);
    const rawMessages = pick(raw, 'MessageList', 'messages');
    if (id === null || !Array.isArray(rawMessages)) continue;
    const messages: TeamsMessage[] = [];
    let skipped = 0;
    const count = Math.min(rawMessages.length, TEAMS_MESSAGES_PER_CONVERSATION_MAX);
    for (let index = 0; index < count; index += 1) {
      const message = rawMessages[index];
      if (!isRecord(message)) { skipped += 1; continue; }
      const type = textOf(pick(message, 'messagetype', 'messageType'), 80);
      const content = textOf(pick(message, 'content'), CONTENT_MAX);
      if (!isChatType(type) || content === null || content.trim().length === 0) { skipped += 1; continue; }
      const html = /html/i.test(type ?? '') || /^\s*<[a-z!]/i.test(content);
      messages.push({
        id: textOf(pick(message, 'id'), 256) ?? `m${index}`,
        at: isoOf(pick(message, 'originalarrivaltime', 'createdTime', 'composetime', 'createdDateTime')),
        sender: senderOf(message),
        html: html ? content : null,
        text: html ? null : content,
        attachments: [],
      });
    }
    // Oldest first; a message with no time keeps its place after the ones before it (a stable sort by the time it has, else the previous time).
    let previous = '';
    const keyed = messages.map((message, index) => { const key = message.at ?? previous; previous = key; return { message, key, index }; });
    keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.index - b.index));
    out.push({ id, name, messages: keyed.map((k) => k.message), skipped });
  }
  return out;
}
