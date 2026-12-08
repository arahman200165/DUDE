import { describe, expect, it } from 'vitest';
import { DROP_URL_MAX, isCaptureDrag, planDrop } from './savesphere-capture-drop';

const file = (name: string): File => new File(['x'], name);

describe('isCaptureDrag', () => {
  it('takes files, links and text, and nothing else', () => {
    expect(isCaptureDrag(['Files'])).toBe(true);
    expect(isCaptureDrag(['text/uri-list', 'text/plain'])).toBe(true);
    expect(isCaptureDrag(['text/plain'])).toBe(true);
    expect(isCaptureDrag(['text/html'])).toBe(false);
    expect(isCaptureDrag(['application/x-thing'])).toBe(false);
    expect(isCaptureDrag(null)).toBe(false);
    expect(isCaptureDrag(undefined)).toBe(false);
  });
});

describe('planDrop', () => {
  it('captures one file item per file and prefers files to the address that came with them', () => {
    const plan = planDrop({ files: [file('a.png'), file('b.pdf')], uriList: 'https://example.com/a.png', text: 'https://example.com/a.png' });
    expect(plan.items.map((item) => item.kind)).toEqual(['file', 'file']);
    expect(plan.skipped).toBe(0);
  });

  it('captures each web link of a uri-list once and ignores comments and other schemes', () => {
    const plan = planDrop({ files: [], uriList: '# comment\r\nhttps://a.test/1\r\nhttps://a.test/1\r\njavascript:alert(1)\r\nftp://x.test/f\r\nhttp://b.test/2\r\n', text: 'https://a.test/1' });
    expect(plan.items).toEqual([{ kind: 'url', url: 'https://a.test/1' }, { kind: 'url', url: 'http://b.test/2' }]);
  });

  it('turns a dropped link given as text into a bookmark and other text into a note', () => {
    expect(planDrop({ files: [], uriList: '', text: ' https://a.test/x ' }).items).toEqual([{ kind: 'url', url: 'https://a.test/x' }]);
    expect(planDrop({ files: [], uriList: '', text: 'some words' }).items).toEqual([{ kind: 'text', text: 'some words' }]);
  });

  it('keeps hostile text as text and takes no unsafe link', () => {
    expect(planDrop({ files: [], uriList: 'javascript:alert(1)', text: '<img src=x onerror=alert(1)>' }).items).toEqual([{ kind: 'text', text: '<img src=x onerror=alert(1)>' }]);
  });

  it('counts folders and anything over the limits as skipped', () => {
    expect(planDrop({ files: [file('a')], uriList: '', text: '', directories: 2 }).skipped).toBe(2);
    expect(planDrop({ files: Array.from({ length: 53 }, (_, i) => file(`f${i}`)), uriList: '', text: '' })).toMatchObject({ skipped: 3 });
    const links = Array.from({ length: DROP_URL_MAX + 5 }, (_, i) => `https://a.test/${i}`).join('\n');
    const plan = planDrop({ files: [], uriList: links, text: '' });
    expect(plan.items).toHaveLength(DROP_URL_MAX);
    expect(plan.skipped).toBe(5);
  });

  it('takes nothing from an empty drop', () => {
    expect(planDrop({ files: [], uriList: '', text: '   ' })).toEqual({ items: [], skipped: 0 });
  });
});
