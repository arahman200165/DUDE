import { describe, expect, it } from 'vitest';
import { HIGHLIGHTER_SWATCHES, INK_TOOL_BUTTONS, PAPER_OPTIONS, PEN_SWATCHES, inkContrastMessage, isBrushedTool, normalizeCssColor, swatchesFor } from './ink-toolbar-model';

describe('ink toolbar model (PD-221, PD-219)', () => {
  it('offers the five tools, four papers and auto as the first pen swatch', () => {
    expect(INK_TOOL_BUTTONS.map((b) => b.tool)).toEqual(['pen', 'highlighter', 'eraser', 'partial-eraser', 'lasso']);
    expect(PAPER_OPTIONS.map((p) => p.paper)).toEqual(['none', 'ruled', 'grid', 'dotted']);
    expect(PEN_SWATCHES[0]!.color).toBe('auto');
    expect(swatchesFor('highlighter')).toBe(HIGHLIGHTER_SWATCHES);
    expect(swatchesFor('lasso')).toBe(PEN_SWATCHES);
    expect(['pen', 'highlighter', 'eraser', 'lasso'].map((t) => isBrushedTool(t as never))).toEqual([true, true, false, false]);
  });

  it('warns about a low-contrast pen colour only, and never for auto or the highlighter', () => {
    expect(inkContrastMessage('pen', '#ffffff', 'rgb(255, 255, 255)')).toContain('Low contrast');
    expect(inkContrastMessage('pen', '#000000', 'rgb(255, 255, 255)')).toBeNull();
    expect(inkContrastMessage('pen', 'auto', 'rgb(255, 255, 255)')).toBeNull();
    expect(inkContrastMessage('highlighter', '#ffe60066', 'rgb(255, 255, 255)')).toBeNull();
    expect(inkContrastMessage('pen', '#ffffff', '')).toBeNull();
  });

  it('leaves a parseable colour alone and does not throw where there is no canvas', () => {
    expect(normalizeCssColor('rgb(1, 2, 3)', document)).toBe('rgb(1, 2, 3)');
    expect(() => normalizeCssColor('color(srgb 1 0 0)', document)).not.toThrow();
  });
});
