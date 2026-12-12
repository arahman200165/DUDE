import { describe, expect, it } from 'vitest';
import {
  AnnotationToolState, INITIAL_TOOLS_STATE, READ_ONLY_LAYER_MESSAGE, VIEW_ONLY_MESSAGE, decideInkAvailability, inkPointerAllowed, isInkTool, reduceTools, toAnnotationColor, toolAvailability, toolForKey, toolShortcut,
  type ToolsState,
} from './tool-state.js';

const writable: ToolsState = { ...INITIAL_TOOLS_STATE, writable: true };

describe('toolForKey', () => {
  it('maps the documented shortcuts and Escape', () => {
    const keys: Record<string, string> = { h: 'highlight', u: 'underline', s: 'strikeout', n: 'note', t: 'textbox', p: 'pen', e: 'eraser', l: 'lasso', Escape: 'select' };
    for (const [key, tool] of Object.entries(keys)) expect(toolForKey({ key })).toBe(tool);
    expect(toolForKey({ key: 'H' })).toBe('highlight');
  });

  it('leaves a key alone when a modifier is down or a text field has it', () => {
    expect(toolForKey({ key: 'h', ctrlKey: true })).toBeNull();
    expect(toolForKey({ key: 'h', metaKey: true })).toBeNull();
    expect(toolForKey({ key: 'h', altKey: true })).toBeNull();
    expect(toolForKey({ key: 'h', target: { tagName: 'TEXTAREA' } as unknown as EventTarget })).toBeNull();
    expect(toolForKey({ key: 'Escape', target: { tagName: 'INPUT' } as unknown as EventTarget })).toBeNull();
    expect(toolForKey({ key: 'h', target: { isContentEditable: true } as unknown as EventTarget })).toBeNull();
    expect(toolForKey({ key: 'q' })).toBeNull();
  });

  it('documents a shortcut for every tool', () => {
    expect(toolShortcut('highlight')).toBe('H');
    expect(toolShortcut('select')).toBe('Esc');
    expect(toolShortcut('lasso')).toBe('L');
  });
});

describe('view-only without a pen (PD-221)', () => {
  it('needs a pen seen or the finger toggle for ink, and says so otherwise', () => {
    expect(decideInkAvailability({ penSeen: false, fingerOrMouse: false })).toEqual({ state: 'view-only', message: VIEW_ONLY_MESSAGE });
    expect(decideInkAvailability({ penSeen: true, fingerOrMouse: false })).toEqual({ state: 'ready', via: 'pen' });
    expect(decideInkAvailability({ penSeen: false, fingerOrMouse: true })).toEqual({ state: 'ready', via: 'finger-or-mouse' });
    expect(decideInkAvailability({ penSeen: true, fingerOrMouse: true })).toEqual({ state: 'ready', via: 'pen' });
    expect(VIEW_ONLY_MESSAGE).toMatch(/connect a pen or enable finger\/mouse input/);
  });

  it('lets a pen always ink and touch and mouse ink only with the toggle', () => {
    expect(inkPointerAllowed('pen', false)).toBe(true);
    expect(inkPointerAllowed('touch', false)).toBe(false);
    expect(inkPointerAllowed('mouse', false)).toBe(false);
    expect(inkPointerAllowed('mouse', true)).toBe(true);
  });

  it('keeps the non-freehand tools on any pointer and the ink tools behind the pen', () => {
    const ctx = { penSeen: false, fingerOrMouse: false, writable: true };
    for (const tool of ['select', 'highlight', 'underline', 'strikeout', 'note', 'textbox'] as const) expect(toolAvailability(tool, ctx).enabled).toBe(true);
    for (const tool of ['pen', 'marker', 'eraser', 'lasso'] as const) {
      expect(isInkTool(tool)).toBe(true);
      expect(toolAvailability(tool, ctx)).toEqual({ enabled: false, reason: VIEW_ONLY_MESSAGE });
      expect(toolAvailability(tool, { ...ctx, penSeen: true }).enabled).toBe(true);
    }
  });

  it('keeps only Select on a layer that is not writable', () => {
    const ctx = { penSeen: true, fingerOrMouse: true, writable: false };
    expect(toolAvailability('select', ctx).enabled).toBe(true);
    expect(toolAvailability('highlight', ctx)).toEqual({ enabled: false, reason: READ_ONLY_LAYER_MESSAGE });
    expect(toolAvailability('pen', ctx).enabled).toBe(false);
  });
});

describe('the tool state machine', () => {
  it('refuses a tool that is off and says why, then accepts it once the pen is seen', () => {
    let s = reduceTools(writable, { type: 'tool', tool: 'pen' });
    expect(s.tool).toBe('select');
    expect(s.notice).toBe(VIEW_ONLY_MESSAGE);
    s = reduceTools(s, { type: 'pen-seen' });
    expect(s.notice).toBeNull();
    s = reduceTools(s, { type: 'tool', tool: 'pen' });
    expect(s.tool).toBe('pen');
  });

  it('turns the finger toggle into ink access and drops back to Select when it goes off with no pen', () => {
    let s = reduceTools(writable, { type: 'finger-or-mouse', on: true });
    s = reduceTools(s, { type: 'tool', tool: 'lasso' });
    expect(s.tool).toBe('lasso');
    s = reduceTools(s, { type: 'finger-or-mouse', on: false });
    expect(s.tool).toBe('select');
    const withPen = reduceTools(reduceTools(writable, { type: 'pen-seen' }), { type: 'tool', tool: 'pen' });
    expect(reduceTools(withPen, { type: 'finger-or-mouse', on: false }).tool).toBe('pen');
  });

  it('ends a writing tool when the layer stops being writable', () => {
    const s = reduceTools(writable, { type: 'tool', tool: 'textbox' });
    expect(reduceTools(s, { type: 'writable', writable: false }).tool).toBe('select');
    expect(reduceTools(writable, { type: 'writable', writable: true })).toBe(writable);
  });

  it('keeps the selection for Select and Lasso only, and Escape clears it', () => {
    let s = reduceTools({ ...writable, penSeen: true }, { type: 'select', pageIndex: 2, ids: ['a', 'b'] });
    expect(s.selection).toEqual({ pageIndex: 2, ids: ['a', 'b'] });
    expect(reduceTools(s, { type: 'tool', tool: 'lasso' }).selection).not.toBeNull();
    expect(reduceTools(s, { type: 'tool', tool: 'highlight' }).selection).toBeNull();
    s = reduceTools(s, { type: 'tool', tool: 'lasso' });
    s = reduceTools(s, { type: 'escape' });
    expect(s.tool).toBe('select');
    expect(s.selection).toBeNull();
    expect(reduceTools(writable, { type: 'select', pageIndex: 0, ids: [] }).selection).toBeNull();
  });

  it('validates colours (alpha is dropped) and font sizes', () => {
    expect(toAnnotationColor('#FFE60066')).toBe('#ffe600');
    expect(toAnnotationColor('auto')).toBeNull();
    expect(toAnnotationColor('red')).toBeNull();
    expect(reduceTools(writable, { type: 'color', group: 'highlight', color: '#76ff0366' }).colors.highlight).toBe('#76ff03');
    expect(reduceTools(writable, { type: 'color', group: 'highlight', color: 'nope' })).toBe(writable);
    expect(reduceTools(writable, { type: 'font-size', size: 18.4 }).fontSize).toBe(18);
    expect(reduceTools(writable, { type: 'font-size', size: 3 })).toBe(writable);
    expect(reduceTools(writable, { type: 'font-size', size: 500 })).toBe(writable);
    expect(reduceTools(writable, { type: 'font-size', size: Number.NaN })).toBe(writable);
  });

  it('notifies subscribers once per change with the previous state', () => {
    const store = new AnnotationToolState({ writable: true });
    const seen: Array<[string, string]> = [];
    const off = store.subscribe((next, previous) => seen.push([previous.tool, next.tool]));
    store.dispatch({ type: 'tool', tool: 'note' });
    store.dispatch({ type: 'tool', tool: 'note' });
    store.dispatch({ type: 'escape' });
    off();
    store.dispatch({ type: 'tool', tool: 'textbox' });
    expect(seen).toEqual([['select', 'note'], ['note', 'select']]);
  });
});
