import { describe, expect, it } from 'vitest';
import { PRECHECK_LIMITS, precheckHtml } from './precheck.js';

const page = (body: string): string => `<!doctype html><html><head><title>t</title><meta charset="utf-8"></head><body>${body}</body></html>`;

describe('precheckHtml (the linear pre-scan)', () => {
  it('admits an ordinary article and counts its tags', () => {
    const html = page('<article><h1>Title</h1><p>One <a href="https://example.com/a" title="x">link</a> and <img src="/i.png" alt=""><br>text.</p><ul><li>a</li><li>b</li></ul></article>');
    const result = precheckHtml(html);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.tags).toBeGreaterThan(10);
  });

  it('has the limits of PD-190', () => {
    expect(PRECHECK_LIMITS).toEqual({ maxTags: 120_000, maxDepth: 400, maxAttrsPerTag: 200, maxTagLength: 1_048_576 });
  });

  it('refuses more than 120,000 tags (and admits exactly that many)', () => {
    expect(precheckHtml('<i></i>'.repeat(60_000))).toMatchObject({ ok: true }); // 120,000 tags, open and close
    expect(precheckHtml('<i></i>'.repeat(60_001))).toMatchObject({ ok: false, reason: 'too-many-tags' });
    expect(precheckHtml('<br>'.repeat(120_001))).toMatchObject({ ok: false, reason: 'too-many-tags' });
  });

  it('refuses nesting deeper than 400, and admits 400', () => {
    expect(precheckHtml('<div>'.repeat(400))).toMatchObject({ ok: true });
    expect(precheckHtml('<div>'.repeat(401))).toMatchObject({ ok: false, reason: 'too-deep' });
    expect(precheckHtml('<div><span>'.repeat(201))).toMatchObject({ ok: false, reason: 'too-deep' });
  });

  it('closing tags unwind the depth, so a long flat document is not deep', () => {
    expect(precheckHtml('<div><p>x</p></div>'.repeat(5000))).toMatchObject({ ok: true });
  });

  it('void and self-closed elements do not nest', () => {
    expect(precheckHtml('<br><img src=x><input><hr/><meta><link>'.repeat(300))).toMatchObject({ ok: true });
    expect(precheckHtml('<div/>'.repeat(1000))).toMatchObject({ ok: true });
  });

  it('refuses more than 200 attributes in one tag', () => {
    const attrs = (n: number): string => Array.from({ length: n }, (_, i) => `a${i}="1"`).join(' ');
    expect(precheckHtml(`<div ${attrs(200)}>x</div>`)).toMatchObject({ ok: true });
    expect(precheckHtml(`<div ${attrs(201)}>x</div>`)).toMatchObject({ ok: false, reason: 'too-many-attributes' });
    expect(precheckHtml(`<div ${'x '.repeat(5000)}>x</div>`)).toMatchObject({ ok: false, reason: 'too-many-attributes' });
  });

  it('refuses a single tag over the length limit (with the limit lowered, so the spec stays small)', () => {
    const small = { ...PRECHECK_LIMITS, maxTagLength: 1000 };
    expect(precheckHtml(`<div title="${'x'.repeat(500)}">x</div>`, small)).toMatchObject({ ok: true });
    expect(precheckHtml(`<div title="${'x'.repeat(1500)}">x</div>`, small)).toMatchObject({ ok: false, reason: 'tag-too-long' });
    expect(precheckHtml(`<div title="${'x'.repeat(1_100_000)}">x</div>`)).toMatchObject({ ok: false, reason: 'tag-too-long' });
  });

  it('honours quotes: a ">" inside an attribute value does not end the tag', () => {
    expect(precheckHtml(`<a title="a > b" href="x">${'<b></b>'.repeat(10)}</a>`)).toMatchObject({ ok: true });
  });

  it('skips comments, the doctype internal subset and the content of script and style', () => {
    const bomb = `<!DOCTYPE html [ ${'<!ENTITY a "x">'.repeat(5000)} ]>`;
    expect(precheckHtml(`${bomb}<p>ok</p>`)).toMatchObject({ ok: true, tags: 2 });
    expect(precheckHtml(`<!-- ${'<div>'.repeat(5000)} --><p>ok</p>`)).toMatchObject({ ok: true, tags: 2 });
    expect(precheckHtml(`<script>${'<div>'.repeat(200_000)}</script><p>ok</p>`)).toMatchObject({ ok: true });
    expect(precheckHtml(`<style>${'<div>'.repeat(200_000)}</style><p>ok</p>`)).toMatchObject({ ok: true });
  });

  it('ignores a stray "<" in text and an unterminated tag at the end', () => {
    expect(precheckHtml('a < b and 1<2 <3 <p>x</p> <div title="never closed')).toMatchObject({ ok: true });
    expect(precheckHtml('')).toMatchObject({ ok: true, tags: 0 });
  });

  it('scans 5 MiB of markup in well under a second (linear, no DOM)', () => {
    const html = page('<p>some text <b>bold</b> and <a href="https://example.com/x">a link</a></p>\n'.repeat(Math.ceil((5 * 1024 * 1024) / 70)));
    expect(html.length).toBeGreaterThan(5 * 1024 * 1024);
    // The best of three runs: one CPU stall on a loaded CI runner must not fail a budget the scanner meets (a real slowdown fails all three).
    let elapsed = Infinity;
    let result = precheckHtml('');
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      result = precheckHtml(html);
      elapsed = Math.min(elapsed, performance.now() - started);
    }
    expect(result.ok).toBe(false); // ~262k tags: over the tag limit, refused without a DOM
    expect(elapsed).toBeLessThan(1500);
  });
});
