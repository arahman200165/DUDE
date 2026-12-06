import { afterEach, describe, expect, it } from 'vitest';
import { KATEX_STYLESHEET_PATH, ensureKatexStylesheet } from './katex-styles';

describe('ensureKatexStylesheet', () => {
  afterEach(() => document.getElementById('dude-katex-stylesheet')?.remove());

  it('adds one stylesheet link under the document base and never a second', () => {
    const first = ensureKatexStylesheet(document);
    const second = ensureKatexStylesheet(document);
    expect(second).toBe(first);
    expect(document.querySelectorAll('link#dude-katex-stylesheet')).toHaveLength(1);
    expect(first.rel).toBe('stylesheet');
    expect(new URL(first.href).pathname.endsWith(`/${KATEX_STYLESHEET_PATH}`)).toBe(true);
  });
});
