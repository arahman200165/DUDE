import { describe, expect, it } from 'vitest';
import { markdownToIR, plainTextToIR } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import type { Block } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import { HUB_VECTORS, INERT_TEXT_ALLOWED, MAIL_VECTORS } from '../processing/hostile-vectors.js';
import { mailBodyOf } from './mail-body.js';
import { sectionBlocks } from './mail-section.js';
import { mailBlobHref } from './mail-types.js';
import { parsedMail } from './mail-fixtures.js';

const BACKSLASH = String.fromCharCode(92);
const ALL = [...HUB_VECTORS, ...MAIL_VECTORS];
const SHA = 'a'.repeat(64);

function withoutFences(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^(`{3,})\s*$/.exec(line)?.[1];
    if (fence === null && marker !== undefined) { fence = marker; continue; }
    if (fence !== null && marker === fence) { fence = null; continue; }
    if (fence === null) out.push(line);
  }
  return out.join('\n');
}
const hasUnescapedLt = (text: string): boolean => { for (let i = 0; i < text.length; i += 1) if (text[i] === '<' && text[i - 1] !== BACKSLASH) return true; return false; };
const targets = (text: string): string[] => [...text.matchAll(/(?<!\\)\]\(([^)]*)\)/g)].map((m) => m[1]!);
const markdownOf = async (html: string, cid?: Map<string, { href: string; name: string }>): Promise<string> => {
  const result = await mailBodyOf({ html, text: null, ...(cid === undefined ? {} : { cidImages: cid }) });
  return result.body.value;
};
/** Every link `href` of a block list (the marks of its inline text). */
function hrefsOf(blocks: Block[]): string[] {
  const out: string[] = [];
  const visit = (list: Block[]): void => {
    for (const block of list) {
      for (const inline of block.inline ?? []) if (inline.t === 'text' && inline.m.link !== undefined) out.push(inline.m.link);
      if (block.children !== undefined) visit(block.children);
    }
  };
  visit(blocks);
  return out;
}

describe('the hostile HTML vectors of both spikes, through the MAIL conversion path (PD-182, PD-190, PD-192)', () => {
  it('has the 30 vectors of the Hub spike and the 26 of the mail spike', () => {
    expect(HUB_VECTORS).toHaveLength(30);
    expect(MAIL_VECTORS).toHaveLength(26);
  });

  for (const [name, dirty] of ALL) {
    it(`is inert in a mail body and in the built section: ${name}`, async () => {
      const out = await markdownOf(`<p>before</p>${dirty}`);
      expect(out).toContain('before');
      const text = withoutFences(out);
      expect(hasUnescapedLt(text), `unescaped < in: ${out}`).toBe(false);
      for (const target of targets(out)) expect(/^(https?:|mailto:)/i.test(target), `non-http target ${target} in: ${out}`).toBe(true);
      expect(/data:|javascript:|vbscript:/i.test(out.replace(/\[image: [^\]]*\]/g, '')), `scheme text in: ${out}`).toBe(false);
      expect(/\bon[a-z]+\s*=/i.test(out), `handler in: ${out}`).toBe(false);
      if (!INERT_TEXT_ALLOWED.has(name) && !name.startsWith('mail:')) expect(/alert\(1\)|onerror|onload|onclick/i.test(out), `payload text in: ${out}`).toBe(false);

      // The same body as a section of a note: no link the editor would render but http(s) and mailto.
      const blocks = sectionBlocks({ mail: parsedMail({ body: { kind: 'markdown', value: out } }), receivedAt: '2026-12-08T00:00:00.000Z', attachments: [] }, 'markdown')!;
      for (const href of hrefsOf(blocks)) expect(/^(https?:|mailto:)/i.test(href), `link ${href}`).toBe(true);
    });
  }

  it('drops script and style CONTENT instead of leaking it as text', async () => {
    const out = await markdownOf('<p>keep</p><script>SECRETSCRIPT()</script><style>.SECRETSTYLE{}</style><noscript>SECRETNOSCRIPT</noscript>');
    expect(out).toContain('keep');
    for (const word of ['SECRETSCRIPT', 'SECRETSTYLE', 'SECRETNOSCRIPT']) expect(out).not.toContain(word);
  });
});

describe('the body of a message', () => {
  it('converts an HTML fragment (no html or body element) through the allowlist converter', async () => {
    const result = await mailBodyOf({ html: '<p>Hello <b>world</b> and <a href="https://ok.example/x">a link</a></p>', text: 'ignored text' });
    expect(result.htmlState).toBe('converted');
    expect(result.body).toEqual({ kind: 'markdown', value: 'Hello **world** and [a link](https://ok.example/x)\n'.trimEnd() });
  });

  it('never loads a remote image: it is a link, and a tracking pixel is gone', async () => {
    const out = await markdownOf('<p>x</p><img src="https://cdn.example/photo.png" alt="Photo" width="300"><img src="https://tracker.example/p.gif" width="1" height="1">');
    expect(out).toContain('[image: Photo](https://cdn.example/photo.png)');
    expect(out).not.toContain('tracker.example');
  });

  it('turns an inline cid: image into a link to its attachment and drops a cid: nobody stored (PD-182)', async () => {
    const cid = new Map([['logo@example.test', { href: mailBlobHref(SHA), name: 'logo.png' }]]);
    const out = await markdownOf('<p>See <img src="cid:Logo@Example.test" width="40"> and <img src="cid:%3Cmissing%40example.test%3E" alt="gone"></p>', cid);
    expect(out).toContain(`[image: logo.png](${mailBlobHref(SHA)})`);
    expect(out).not.toContain('missing');
    expect(out).not.toContain('gone');
    expect((await markdownOf('<img src="cid:logo@example.test">')).trim()).toBe('');
  });

  it('shows the alt text of a cid: image in the link when it has one', async () => {
    const cid = new Map([['c1', { href: mailBlobHref(SHA), name: 'file.png' }]]);
    expect(await markdownOf('<img src="cid:c1" alt="Our logo">', cid)).toContain('[image: Our logo](');
  });

  it('falls back to the text part when there is no HTML, as plain text that is never read as Markdown', async () => {
    const result = await mailBodyOf({ html: null, text: '# not a heading\n- not a list\n[a](javascript:alert(1))' });
    expect(result.htmlState).toBe('none');
    expect(result.body).toEqual({ kind: 'plain', value: '# not a heading\n- not a list\n[a](javascript:alert(1))' });
    const blocks = plainTextToIR(result.body.value);
    expect(blocks.every((block) => block.type === 'paragraph')).toBe(true);
    expect(hrefsOf(blocks)).toEqual([]);
  });

  it('falls back to the text part when the HTML is refused (the pre-scan: 500 nested divs) and says so', async () => {
    const result = await mailBodyOf({ html: '<div>'.repeat(500), text: 'the text version' });
    expect(result).toEqual({ body: { kind: 'plain', value: 'the text version' }, htmlState: 'skipped' });
  });

  it('uses the text part when the HTML has nothing to show (an image-only message with no stored image)', async () => {
    const result = await mailBodyOf({ html: '<p><img src="cid:nobody"></p>', text: 'alt text body' });
    expect(result).toEqual({ body: { kind: 'plain', value: 'alt text body' }, htmlState: 'converted' });
  });

  it('is empty when there is nothing readable at all', async () => {
    expect(await mailBodyOf({ html: '   ', text: '  ' })).toEqual({ body: { kind: 'empty', value: '' }, htmlState: 'none' });
  });

  it('reads the converter\'s Markdown as Markdown without honouring a block-id suffix or front matter', () => {
    const blocks = markdownOf2('---\ntitle: x\n---\n\nPara ^abc123');
    expect(JSON.stringify(blocks)).toContain('Para ^abc123');
  });
});

function markdownOf2(text: string): Block[] {
  return markdownToIR(text, { softBreaks: 'break', frontMatter: 'keep', blockIdSuffix: false }).blocks;
}
