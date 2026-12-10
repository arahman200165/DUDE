import { normalizeUrl } from '@dude-devtools/savesphere';
import { precheckHtml } from '../../../processing/precheck.js';
import { htmlToMarkdown } from '../../../processing/html-to-markdown.js';
import { escapeInlineMarkdown, escapeLeadingMarker, renderTextWithLinks } from '../import-text.js';

/**
 * A Teams conversation as one Markdown note (32-SS3, Milestone 918, PD-197 importer 5, PD-182). Both Teams paths end here: the work or school self-chat read through Graph and the personal data export. Messages
 * come in OLDEST FIRST; the body is one section per day (`## 2024-03-12`) and one paragraph per message (time, sender in bold, text). A message that is HTML goes through the allowlist converter of PD-190 (text
 * and Markdown syntax for a closed list of elements, never HTML) after its emoji pictures are turned into their characters and its text is flattened into one paragraph (a list or heading inside a chat line never
 * becomes structure of the note); a message that is plain text has every character escaped. Links in the text are collected so the importer can make bookmarks of them; an attachment is referenced as a link to where
 * Teams keeps it (the importer never downloads it). `linkedom` is loaded lazily, in the parse worker only.
 */
export interface TeamsMessage {
  id: string;
  /** An ISO instant, or null when the source had none that parsed. */
  at: string | null;
  sender: string | null;
  html: string | null;
  text: string | null;
  attachments: ReadonlyArray<{ name: string; url: string | null }>;
}

export interface TeamsLink { url: string; sender: string | null; at: string | null }

export interface TeamsConversationText {
  markdown: string;
  /** Messages that produced a paragraph. */
  count: number;
  links: Map<string, TeamsLink>;
  firstAt: string | null;
  lastAt: string | null;
  /** Messages whose HTML was refused by the pre-scan or could not be parsed (their text is dropped). */
  unreadable: number;
}

const MESSAGE_CHARS_MAX = 200_000;
const LINKS_MAX = 5_000;

type Dom = (html: string) => { document: Document };
let domPromise: Promise<Dom> | undefined;
const dom = (): Promise<Dom> => { domPromise ??= import('linkedom').then((m) => m.parseHTML as unknown as Dom); return domPromise; };

/** One HTML message as flattened Markdown plus the http(s) addresses of its links; null when it cannot be read. */
export async function htmlMessageToMarkdown(html: string): Promise<{ text: string; urls: string[] } | null> {
  const clipped = html.length > MESSAGE_CHARS_MAX ? html.slice(0, MESSAGE_CHARS_MAX) : html;
  if (!precheckHtml(clipped).ok) return null;
  try {
    const parse = await dom();
    const { document } = parse(`<!doctype html><html><body>${clipped}</body></html>`);
    const body = document.body as unknown as (Node & Element) | null;
    if (body === null) return { text: '', urls: [] };
    for (const img of Array.from(body.querySelectorAll('img'))) {
      const isEmoji = /emoji/i.test(img.getAttribute('itemtype') ?? '') || /emoji/i.test(img.getAttribute('class') ?? '');
      const alt = img.getAttribute('alt') ?? '';
      if (isEmoji && alt.length > 0 && alt.length <= 16) img.replaceWith(document.createTextNode(alt) as unknown as Node);
    }
    const urls: string[] = [];
    for (const a of Array.from(body.querySelectorAll('a[href]'))) {
      const href = a.getAttribute('href') ?? '';
      if (/^https?:\/\//i.test(href) && normalizeUrl(href) !== null) urls.push(href);
    }
    const markdown = htmlToMarkdown(body).trim();
    return { text: markdown, urls };
  } catch {
    return null;
  }
}

/** A converter's Markdown flattened to ONE paragraph: lines joined by hard breaks, a line that would start a block loses its marker. */
export function flattenParagraph(markdown: string): string {
  return markdown.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).map((line, index) => (index === 0 ? line : escapeLeadingMarker(line))).join('\\\n');
}

const dayOf = (at: string | null): string | null => (at === null ? null : at.slice(0, 10));
const timeOf = (at: string | null): string => (at === null ? '' : `${at.slice(11, 16)} `);

export async function renderTeamsConversation(messages: readonly TeamsMessage[]): Promise<TeamsConversationText> {
  const out: string[] = [];
  const links = new Map<string, TeamsLink>();
  let day: string | null = null;
  let count = 0;
  let unreadable = 0;
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  const note = (url: string, message: TeamsMessage): void => {
    if (links.size >= LINKS_MAX) return;
    const key = normalizeUrl(url);
    if (key !== null && !links.has(key)) links.set(key, { url, sender: message.sender, at: message.at });
  };
  for (const message of messages) {
    const lines: string[] = [];
    if (message.html !== null && message.html.trim().length > 0) {
      const converted = await htmlMessageToMarkdown(message.html);
      if (converted === null) unreadable += 1;
      else {
        const flat = flattenParagraph(converted.text);
        if (flat.length > 0) lines.push(flat);
        for (const url of converted.urls) note(url, message);
      }
    } else if (message.text !== null && message.text.trim().length > 0) {
      const flat = message.text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
        .map((line) => renderTextWithLinks(line.slice(0, 20_000), (url) => note(url, message))).map((line, index) => (index === 0 ? line : escapeLeadingMarker(line))).join('\\\n');
      if (flat.length > 0) lines.push(flat);
    }
    for (const attachment of message.attachments.slice(0, 20)) {
      const name = escapeInlineMarkdown(attachment.name.slice(0, 200) || 'attachment');
      const url = attachment.url !== null && /^https?:\/\//i.test(attachment.url) && normalizeUrl(attachment.url) !== null ? attachment.url.replace(/[()<>"'`\\\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`) : null;
      lines.push(url === null ? `attachment: ${name}` : `attachment: [${name}](${url})`);
    }
    if (lines.length === 0) continue;
    count += 1;
    if (message.at !== null) { firstAt ??= message.at; lastAt = message.at; }
    const date = dayOf(message.at);
    if (date !== null && date !== day) { out.push(`## ${date}`); day = date; }
    const sender = message.sender === null || message.sender.length === 0 ? '' : `**${escapeInlineMarkdown(message.sender.slice(0, 200))}**: `;
    const prefix = `${timeOf(message.at)}${sender}`;
    out.push(`${prefix}${lines.map((line, index) => (index === 0 && prefix.length > 0 ? line : escapeLeadingMarker(line))).join('\\\n')}`);
  }
  return { markdown: out.join('\n\n'), count, links, firstAt, lastAt, unreadable };
}
