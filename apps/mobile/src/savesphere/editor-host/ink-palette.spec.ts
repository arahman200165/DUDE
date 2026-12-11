import { describe, expect, it } from 'vitest';
import { encodeToEditor } from '@dude-devtools/savesphere/bridge/index';
import {
  HIGHLIGHTER_SWATCHES, HIGHLIGHTER_WIDTHS, INITIAL_PALETTE, PAPERS, PEN_SWATCHES, PEN_WIDTHS, argbOfHex, drawsInk, hexOfArgb, paletteToolSettings, selectColour, selectPaper, selectTool, selectWidth, stopInking,
  nativeInkProps, swatchesFor, wetStyle,
} from './ink-palette';

describe('palette state', () => {
  it('starts with ink mode off, the pen, the middle width and auto', () => {
    expect(INITIAL_PALETTE).toMatchObject({ active: false, tool: 'pen', widthIndex: 1, penColour: 'auto', paper: 'none' });
    expect(paletteToolSettings(INITIAL_PALETTE)).toEqual({ active: false, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto' });
  });

  it('choosing a tool turns ink mode on, and stopping turns it off without losing the choices', () => {
    const marker = selectColour(selectWidth(selectTool(INITIAL_PALETTE, 'pen'), 2), '#d32f2f');
    expect(marker).toMatchObject({ active: true, tool: 'pen', widthIndex: 2, penColour: '#d32f2f' });
    const off = stopInking(marker);
    expect(off).toMatchObject({ active: false, penColour: '#d32f2f', widthIndex: 2 });
    expect(selectTool(off, 'pen')).toMatchObject({ active: true, penColour: '#d32f2f' });
    // No change returns the same object (a React state setter then skips a render).
    expect(selectTool(marker, 'pen')).toBe(marker);
    expect(selectWidth(marker, 2)).toBe(marker);
    expect(stopInking(off)).toBe(off);
  });

  it('keeps one colour per drawing tool, and the three stock widths of the brush of the tool', () => {
    let s = selectTool(INITIAL_PALETTE, 'pen');
    s = selectColour(s, '#1976d2');
    s = selectTool(s, 'highlighter');
    expect(paletteToolSettings(s)).toEqual({ active: true, tool: 'highlighter', brush: 'highlighter', size: 16, color: '#ffe60066' });
    s = selectColour(s, '#ff408166');
    expect(paletteToolSettings(selectWidth(s, 0)).size).toBe(HIGHLIGHTER_WIDTHS[0]);
    expect(paletteToolSettings(selectTool(s, 'pen'))).toMatchObject({ color: '#1976d2', size: 2.4 });
    expect([0, 1, 2].map(i => paletteToolSettings(selectWidth(selectTool(INITIAL_PALETTE, 'pen'), i as 0 | 1 | 2)).size)).toEqual([...PEN_WIDTHS]);
  });

  it('ignores a colour that is not a swatch of the tool, and the eraser and lasso have no colours', () => {
    const pen = selectTool(INITIAL_PALETTE, 'pen');
    expect(selectColour(pen, '#123456')).toBe(pen);
    expect(selectColour(pen, '#ffe60066')).toBe(pen);
    expect(selectColour(selectTool(INITIAL_PALETTE, 'eraser'), '#d32f2f')).toMatchObject({ penColour: 'auto' });
    expect(swatchesFor('eraser')).toEqual([]);
    expect(swatchesFor('lasso')).toEqual([]);
    expect(swatchesFor('pen')[0]!.colour).toBe('auto');
    expect(drawsInk('pen') && drawsInk('highlighter') && !drawsInk('eraser') && !drawsInk('lasso')).toBe(true);
  });

  it('every palette value is one the bridge accepts', () => {
    const tools = (['pen', 'highlighter', 'eraser', 'lasso'] as const).flatMap(tool => [0, 1, 2].flatMap(width => [...PEN_SWATCHES, ...HIGHLIGHTER_SWATCHES].map(sw => selectColour(selectWidth(selectTool(INITIAL_PALETTE, tool), width as 0 | 1 | 2), sw.colour))));
    for (const state of tools) expect(encodeToEditor({ type: 'ink-tool', ...paletteToolSettings(state) }).ok).toBe(true);
    for (const { paper } of PAPERS) expect(encodeToEditor({ type: 'ink-command', command: 'set-paper', paper }).ok).toBe(true);
    expect(selectPaper(INITIAL_PALETTE, 'grid').paper).toBe('grid');
  });
});

describe('the wet layer colour', () => {
  it('turns hex into the unsigned ARGB number the native module takes, and back', () => {
    expect(argbOfHex('#d32f2f')).toBe(0xffd32f2f);
    expect(argbOfHex('#ffe60066')).toBe(0x66ffe600);
    expect(argbOfHex('#000000')).toBe(0xff000000);
    expect(argbOfHex('auto')).toBeNull();
    expect(argbOfHex('#fff')).toBeNull();
    expect(argbOfHex('red')).toBeNull();
    for (const hex of ['#d32f2f', '#ffe60066', '#00000080', '#ffffff']) expect(hexOfArgb(argbOfHex(hex)!)).toBe(hex);
    expect(hexOfArgb(-1)).toBeNull();
    expect(hexOfArgb(2 ** 32)).toBeNull();
    expect(hexOfArgb(1.5)).toBeNull();
  });

  it('resolves auto to the theme foreground (opaque) for the wet stroke only, and passes explicit colours through', () => {
    expect(wetStyle({ brush: 'pressure-pen', size: 2.4, color: 'auto' }, '#e6e6e6')).toEqual({ tool: 'pen', size: 2.4, argb: 0xffe6e6e6 });
    expect(wetStyle({ brush: 'pressure-pen', size: 2.4, color: 'auto' }, '#e6e6e6cc').argb).toBe(0xffe6e6e6);
    expect(wetStyle({ brush: 'marker', size: 3, color: '#1976d2' }, '#e6e6e6')).toEqual({ tool: 'marker', size: 3, argb: 0xff1976d2 });
    expect(wetStyle({ brush: 'highlighter', size: 16, color: '#ffe60066' }, '#e6e6e6')).toEqual({ tool: 'highlighter', size: 16, argb: 0x66ffe600 });
    // A theme token that is not a hex colour must not crash the wet layer.
    expect(wetStyle({ brush: 'pressure-pen', size: 2.4, color: 'auto' }, 'rgb(1,2,3)').argb).toBe(0xff000000);
  });
});

describe('nativeInkProps', () => {
  const wet = { tool: 'pen', size: 2.4, argb: 0xff112233 } as const;
  it('maps the controller state to the container props, with the reported scale over the device ratio', () => {
    const rect = { x: 1, y: 2, width: 3, height: 4 };
    expect(nativeInkProps({ enabled: true, rect, scale: 2.625, wet }, 3)).toEqual({ enabled: true, tool: 'pen', brushSize: 2.4, colour: 0xff112233, pixelRatio: 2.625, inkRect: rect });
    expect(nativeInkProps({ enabled: true, rect, scale: null, wet }, 3).pixelRatio).toBe(3);
  });
  it('is disabled without a rect or a wet style, whatever else says', () => {
    expect(nativeInkProps({ enabled: true, rect: null, scale: 2, wet }, 3).enabled).toBe(false);
    expect(nativeInkProps({ enabled: true, rect: { x: 0, y: 0, width: 1, height: 1 }, scale: 2, wet: null }, 3)).toMatchObject({ enabled: false, tool: 'pen', brushSize: 2.4, colour: 0xff000000 });
  });
});
