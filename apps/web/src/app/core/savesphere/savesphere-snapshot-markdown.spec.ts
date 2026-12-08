import { describe, expect, it } from 'vitest';
import { parseInlineRuns, parseSnapshotMarkdown, safeLinkTarget, type InlineRun, type SnapshotBlock } from './savesphere-snapshot-markdown';

const textOf = (runs: readonly InlineRun[]): string => runs.map((run) => run.text).join('');
const runsOf = (block: SnapshotBlock | undefined): readonly InlineRun[] => (block !== undefined && 'runs' in block ? block.runs : []);
const allRuns = (blocks: readonly SnapshotBlock[]): InlineRun[] =>
  blocks.flatMap((block) => (block.kind === 'list' ? block.items.flatMap((item) => [...item.runs]) : block.kind === 'pre' || block.kind === 'rule' ? [] : [...block.runs]));

describe('parseSnapshotMarkdown', () => {
  it('reads headings, paragraphs, lists, quotes, code, tables and rules', () => {
    const blocks = parseSnapshotMarkdown([
      '# Title', '', 'First line', 'second line.', '', '- one', '  - nested', '- two', '', '1. a', '2. b', '', '> quoted', '> text', '', '```', 'code <b>', '```', '', '| a | b |', '| - | - |', '', '---', 'after',
    ].join('\n'));
    expect(blocks.map((block) => block.kind)).toEqual(['heading', 'paragraph', 'list', 'list', 'quote', 'pre', 'pre', 'rule', 'paragraph']);
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 1 });
    expect(textOf(runsOf(blocks[1]))).toBe('First line second line.');
    expect(blocks[2]).toMatchObject({ kind: 'list', ordered: false, items: [{ depth: 0 }, { depth: 1 }, { depth: 0 }] });
    expect(blocks[3]).toMatchObject({ kind: 'list', ordered: true });
    expect(textOf(runsOf(blocks[4]))).toBe('quoted text');
    expect(blocks[5]).toEqual({ kind: 'pre', text: 'code <b>' });
  });

  it('reads emphasis, strong, code and links, and keeps snake_case and stars in words as text', () => {
    const runs = parseInlineRuns('a **bold** and *it* and `c_o_d_e` and [site](https://example.com/x_(y)) and snake_case_name');
    expect(runs.find((run) => run.strong)?.text).toBe('bold');
    expect(runs.find((run) => run.em)?.text).toBe('it');
    expect(runs.find((run) => run.code)?.text).toBe('c_o_d_e');
    expect(runs.find((run) => run.href !== null)).toMatchObject({ text: 'site', href: 'https://example.com/x_(y)' });
    expect(textOf(runs)).toBe('a bold and it and c_o_d_e and site and snake_case_name');
  });

  it('never makes a link of a script, data or other unsafe target', () => {
    for (const target of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'data:text/html;base64,PHNjcmlwdD4=', 'vbscript:x', 'file:///c:/x', '//evil.example/x']) {
      const runs = parseInlineRuns(`[click me](${target})`);
      expect(runs.every((run) => run.href === null), target).toBe(true);
      expect(textOf(runs)).toBe('click me');
      expect(safeLinkTarget(target), target).toBeNull();
    }
    expect(safeLinkTarget('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(safeLinkTarget('https://example.com/a "title"')).toBe('https://example.com/a');
  });

  it('shows an image as text and fetches nothing', () => {
    const runs = parseInlineRuns('![a chart](https://tracker.example/pixel.png) and ![](https://x.example/y.png)');
    expect(textOf(runs)).toBe('[image: a chart] and [image: no description]');
    expect(runs.every((run) => run.href === null)).toBe(true);
  });

  it('keeps hostile HTML as inert text (the template draws text nodes, so it can never run)', () => {
    const hostile = [
      '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<iframe src="javascript:alert(1)"></iframe>', '<svg onload=alert(1)>', '<a href="javascript:alert(1)">x</a>',
      '[x](javascript:alert(1)) <b>', '**<script>**', '`<script>`', '<style>@import url(//evil)</style>',
    ];
    const blocks = parseSnapshotMarkdown(hostile.join('\n\n'));
    for (const run of allRuns(blocks)) expect(run.href, run.text).toBeNull();
    // The raw characters survive as text: nothing was interpreted, stripped or turned into markup.
    expect(textOf(allRuns(blocks))).toContain('<script>alert(1)</script>');
    expect(textOf(allRuns(blocks))).toContain('<img src=x onerror=alert(1)>');
  });

  it('stops nesting at a bound and reads at most the asked characters', () => {
    const deep = parseInlineRuns('*'.repeat(10) + 'x' + '*'.repeat(10));
    expect(textOf(deep).includes('x')).toBe(true);
    expect(parseSnapshotMarkdown('a'.repeat(100) + '\n\n' + 'b'.repeat(100), 100)).toHaveLength(1);
    expect(parseSnapshotMarkdown('')).toEqual([]);
  });
});
