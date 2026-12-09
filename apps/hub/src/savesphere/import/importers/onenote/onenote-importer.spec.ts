import { describe, expect, it } from 'vitest';
import { convertOneNotePage, resourceIdOf, resourceIdsIn } from '../../graph/onenote-html.js';
import type { OneNoteResourceInfo } from '../../graph/onenote-html.js';
import { PRODUCTION_IMPORTERS } from '../../importers.js';
import { onenoteImporter } from './onenote-importer.js';

/**
 * The OneNote page converter and importer registration (32-SS3, Milestone 918, PD-197 importer 3, PD-182, PD-190). The converter is the allowlist converter of PD-190 plus the OneNote-specific parts (tasks,
 * pictures, files, layout ignored). The importer through the real pipeline (snapshot, parse, preview, commit) is specced with the engine in `graph/graph-import.spec.ts`. Every page here is invented.
 */
const url = (id: string): string => `https://graph.microsoft.com/v1.0/users/me/onenote/resources/${id}/$value`;
const sha = 'a'.repeat(64);
const resources = (...ids: string[]): Map<string, OneNoteResourceInfo> => new Map(ids.map((id) => [id, { sha256: sha, mediaType: 'image/png' }]));
const page = (body: string, head = '<title>Invented</title>'): string => `<html><head>${head}</head><body style="font-size:11pt">${body}</body></html>`;

describe('OneNote page conversion', () => {
  it('converts text, headings, lists and tables, and ignores the absolute positioning of an outline', async () => {
    const converted = await convertOneNotePage(page('<div style="position:absolute;left:48px;top:120px" data-id="o1"><h2>Heading</h2><p>Some <b>bold</b>, <i>italic</i> and <a href="https://example.test/x">a link</a>.</p><ol><li>one</li><li>two</li></ol><table><tr><td>a</td><td>b</td></tr></table></div>'), new Map());
    expect(converted!.title).toBe('Invented');
    expect(converted!.markdown).toContain('## Heading');
    expect(converted!.markdown).toContain('Some **bold**, *italic* and [a link](https://example.test/x).');
    expect(converted!.markdown).toMatch(/1\. one\n2\. two/);
    expect(converted!.markdown).not.toContain('position');
    expect(converted!.markdown).not.toContain('<');
  });

  it('turns to-do tags into task items (completed or not, with other tags alongside) and leaves other tags as plain text', async () => {
    const converted = await convertOneNotePage(page('<p data-tag="to-do">open task</p><p data-tag="to-do:completed">done task</p><p data-tag="to-do, important">tagged task</p><p data-tag="important">just important</p>'), new Map());
    expect(converted!.markdown.split('\n').filter((l) => l.length > 0)).toEqual(['- [ ] open task', '- [x] done task', '- [ ] tagged task', 'just important']);
  });

  it('links a stored picture as [image: name] and a stored file as a link, and uses the alt text or a generated name', async () => {
    const converted = await convertOneNotePage(
      page(`<p><img src="${url('r1')}" data-fullres-src="${url('r1')}" alt="a diagram"/></p><p><img src="${url('r2')}"/></p><p><object data="${url('r3')}" data-attachment="report.pdf" type="application/pdf"></object></p>`),
      resources('r1', 'r2', 'r3'),
    );
    expect(converted!.markdown).toContain(`[image: a diagram](/api/v1/savesphere/blobs/${sha})`);
    expect(converted!.markdown).toContain(`[image: image-2.png](/api/v1/savesphere/blobs/${sha})`);
    expect(converted!.markdown).toContain(`[report.pdf](/api/v1/savesphere/blobs/${sha})`);
    expect(converted!.used.map((u) => u.id)).toEqual(['r1', 'r2', 'r3']);
    expect(converted!.warnings).toEqual([]);
  });

  it('says "(attachment missing)" for a resource that was not stored, and never loads a picture from another host', async () => {
    const converted = await convertOneNotePage(page(`<p><img src="${url('gone')}"/></p><p><img src="https://tracker.example.test/pixel.png" alt="px"/></p>`), new Map());
    expect(converted!.markdown).toContain('(attachment missing)');
    expect(converted!.markdown).not.toContain('tracker');
    expect(converted!.markdown).not.toContain('pixel');
    expect(converted!.warnings).toEqual(['attachment-missing']);
  });

  it('is never HTML: script, style, event handlers and javascript links become nothing or text', async () => {
    const converted = await convertOneNotePage(page('<script>alert(1)</script><style>p{color:red}</style><p onclick="steal()">text <a href="javascript:alert(2)">bad link</a></p><iframe src="https://example.test"></iframe>'), new Map());
    expect(converted!.markdown).toContain('text');
    for (const forbidden of ['<script', 'alert(1)', 'onclick', 'javascript:', '<iframe', 'color:red']) expect(converted!.markdown).not.toContain(forbidden);
  });

  it('strips the private-use marker characters the converter itself uses from the input, so a page cannot forge an attachment', async () => {
    const converted = await convertOneNotePage(page('<p>M0 forged</p>'), resources('r1'));
    expect(converted!.markdown).not.toContain(`/blobs/${sha}`);
    expect(converted!.used).toEqual([]);
  });

  it('refuses a document the pre-scan refuses (too deep) instead of handing it to the DOM', async () => {
    expect(await convertOneNotePage(page('<div>'.repeat(450) + 'x' + '</div>'.repeat(450)), new Map())).toBeNull();
    expect(await convertOneNotePage('', new Map())).toEqual({ title: null, markdown: '', used: [], warnings: [] });
  });

  it('reads resource ids from URLs and from raw HTML, percent-decoded, once each, at most a bounded number', () => {
    expect(resourceIdOf(url('abc-123'))).toBe('abc-123');
    expect(resourceIdOf('https://graph.microsoft.com/v1.0/users/me/onenote/resources/a%21b/$value')).toBe('a!b');
    expect(resourceIdOf('https://example.test/other')).toBeNull();
    expect(resourceIdOf(null)).toBeNull();
    expect(resourceIdsIn(`<img src="${url('one')}" data-fullres-src="${url('one')}"/><object data="${url('two')}"></object>`)).toEqual(['one', 'two']);
    const many = Array.from({ length: 300 }, (_, i) => `<img src="${url(`r${i}`)}"/>`).join('');
    expect(resourceIdsIn(many, 100)).toHaveLength(100);
  });
});

describe('OneNote importer registration', () => {
  it('is registered, takes no upload and has a stable kind', () => {
    expect(PRODUCTION_IMPORTERS).toContain(onenoteImporter);
    expect(onenoteImporter).toMatchObject({ kind: 'onenote', label: 'OneNote', accepts: ['zip'], uploadable: false });
  });
});
