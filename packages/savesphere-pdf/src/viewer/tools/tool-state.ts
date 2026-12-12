/**
 * The annotation tool state machine and the rules it enforces (32-SS4, Milestone 978, PD-221, PD-226). Pure and framework-free: the web toolbar, a later Android toolbar and the specs all drive the
 * same reducer.
 *
 * Reading of PD-221 and PD-226 for a PDF: **freehand ink needs a pen**. The pen, the marker, the eraser and the lasso are enabled once a pen has been seen (`pointerType === 'pen'` on any
 * pointer event) or when the per-device "Draw with finger or mouse" toggle is on; without either the tools bar says so and the page stays view-only for ink. Text markup, comments and text boxes
 * are not freehand, so any pointer (mouse, touch or pen) creates and edits them. Every tool that writes needs a writable layer (the Hub link is live); a read-only layer keeps only Select.
 */
import { ANNOTATION_LIMITS } from '../../limits.js';
import { DEFAULT_ANNOTATION_COLORS, DEFAULT_TEXTBOX_FONT_SIZE } from '../../types.js';

export const ANNOTATION_TOOLS = ['select', 'highlight', 'underline', 'strikeout', 'note', 'textbox', 'pen', 'marker', 'eraser', 'lasso'] as const;
export type AnnotationToolName = (typeof ANNOTATION_TOOLS)[number];

/** The tools that draw or select freehand and so need a pen (or the finger/mouse toggle). */
export const INK_ANNOTATION_TOOLS: readonly AnnotationToolName[] = ['pen', 'marker', 'eraser', 'lasso'];
/** The tools that mark up the text selection. */
export const MARKUP_TOOLS: readonly AnnotationToolName[] = ['highlight', 'underline', 'strikeout'];

export const isInkTool = (tool: AnnotationToolName): boolean => INK_ANNOTATION_TOOLS.includes(tool);
export const isMarkupTool = (tool: AnnotationToolName): tool is 'highlight' | 'underline' | 'strikeout' => MARKUP_TOOLS.includes(tool);

/** The keyboard shortcuts documented in the toolbar's tooltips. Escape returns to Select. */
export const TOOL_KEYS: Readonly<Record<string, AnnotationToolName>> = {
  h: 'highlight',
  u: 'underline',
  s: 'strikeout',
  n: 'note',
  t: 'textbox',
  p: 'pen',
  m: 'marker',
  e: 'eraser',
  l: 'lasso',
};

export const TOOL_LABELS: Readonly<Record<AnnotationToolName, string>> = {
  select: 'Select',
  highlight: 'Highlight',
  underline: 'Underline',
  strikeout: 'Strike-out',
  note: 'Note',
  textbox: 'Text box',
  pen: 'Pen',
  marker: 'Marker',
  eraser: 'Eraser',
  lasso: 'Lasso',
};

export const toolShortcut = (tool: AnnotationToolName): string | null => (tool === 'select' ? 'Esc' : (Object.entries(TOOL_KEYS).find(([, name]) => name === tool)?.[0] ?? '').toUpperCase() || null);

/** What a key event means for the tool bar: a tool, or null when the key is not ours (a modifier is down, or the key went to a text field). */
export function toolForKey(event: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; target?: EventTarget | null }): AnnotationToolName | null {
  const target = event.target as { tagName?: string; isContentEditable?: boolean } | null | undefined;
  if (target?.isContentEditable === true || target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.tagName === 'SELECT') return null;
  if (event.ctrlKey === true || event.metaKey === true || event.altKey === true) return null;
  if (event.key === 'Escape') return 'select';
  return TOOL_KEYS[event.key.toLowerCase()] ?? null;
}

// ---- Input availability -------------------------------------------------------------------------------------------------------------------------------

export const VIEW_ONLY_MESSAGE = 'View-only: connect a pen or enable finger/mouse input to draw.';
export const READ_ONLY_LAYER_MESSAGE = 'Annotations are read-only until the Hub link is live.';

export type InkAvailability = { readonly state: 'ready'; readonly via: 'pen' | 'finger-or-mouse' } | { readonly state: 'view-only'; readonly message: string };

/** Whether freehand ink can be written: a pen has been seen, or the finger/mouse toggle is on. The pen wins when both hold (it is what palm rejection follows). */
export function decideInkAvailability(input: { penSeen: boolean; fingerOrMouse: boolean }): InkAvailability {
  if (input.penSeen) return { state: 'ready', via: 'pen' };
  if (input.fingerOrMouse) return { state: 'ready', via: 'finger-or-mouse' };
  return { state: 'view-only', message: VIEW_ONLY_MESSAGE };
}

/** Whether a pointer of this kind may create or erase ink (a pen always; touch and mouse only with the toggle). Matches the ink controller's `inkInputAllowed`. */
export const inkPointerAllowed = (pointerType: string, fingerOrMouse: boolean): boolean => pointerType === 'pen' || fingerOrMouse;

export interface ToolAvailability {
  readonly enabled: boolean;
  /** Why not, as a sentence for the toolbar. */
  readonly reason?: string;
}

export function toolAvailability(tool: AnnotationToolName, context: { penSeen: boolean; fingerOrMouse: boolean; writable: boolean }): ToolAvailability {
  if (tool === 'select') return { enabled: true };
  if (!context.writable) return { enabled: false, reason: READ_ONLY_LAYER_MESSAGE };
  if (isInkTool(tool)) {
    const ink = decideInkAvailability(context);
    if (ink.state === 'view-only') return { enabled: false, reason: ink.message };
  }
  return { enabled: true };
}

// ---- The state machine --------------------------------------------------------------------------------------------------------------------------------

export type ColorGroup = 'highlight' | 'underline' | 'strikeout' | 'note' | 'textbox';

export interface AnnotationSelection {
  readonly pageIndex: number;
  readonly ids: readonly string[];
}

export interface ToolsState {
  readonly tool: AnnotationToolName;
  /** A pen has been seen on any pointer event (the ink tool state's `penDetected`). */
  readonly penSeen: boolean;
  /** This device's "Draw with finger or mouse" toggle. */
  readonly fingerOrMouse: boolean;
  /** The layer accepts writes (the Hub link is live and the layer is bound to these exact bytes). */
  readonly writable: boolean;
  readonly colors: Readonly<Record<ColorGroup, string>>;
  readonly fontSize: number;
  /** The selected annotations of one page (markup, comments, text boxes; ink selection belongs to the ink controller). */
  readonly selection: AnnotationSelection | null;
  /** The last refusal, until the next successful change. */
  readonly notice: string | null;
}

export type ToolsAction =
  | { type: 'tool'; tool: AnnotationToolName }
  | { type: 'escape' }
  | { type: 'pen-seen' }
  | { type: 'finger-or-mouse'; on: boolean }
  | { type: 'writable'; writable: boolean }
  | { type: 'select'; pageIndex: number; ids: readonly string[] }
  | { type: 'clear-selection' }
  | { type: 'color'; group: ColorGroup; color: string }
  | { type: 'font-size'; size: number };

export const INITIAL_TOOLS_STATE: ToolsState = Object.freeze({
  tool: 'select',
  penSeen: false,
  fingerOrMouse: false,
  writable: false,
  colors: Object.freeze({
    highlight: DEFAULT_ANNOTATION_COLORS.highlight,
    underline: DEFAULT_ANNOTATION_COLORS.underline,
    strikeout: DEFAULT_ANNOTATION_COLORS.strikeout,
    note: DEFAULT_ANNOTATION_COLORS.comment,
    textbox: DEFAULT_ANNOTATION_COLORS.textbox,
  }),
  fontSize: DEFAULT_TEXTBOX_FONT_SIZE,
  selection: null,
  notice: null,
});

/** The colour group a tool writes with, or null for a tool with no annotation colour (the ink tools use the ink colour). */
export function colorGroupOf(tool: AnnotationToolName): ColorGroup | null {
  return tool === 'highlight' || tool === 'underline' || tool === 'strikeout' || tool === 'note' || tool === 'textbox' ? tool : null;
}

/** `#rrggbbaa` (an ink swatch with opacity) or `#rrggbb` to the stored `#rrggbb`; anything else is rejected. */
export function toAnnotationColor(value: string): string | null {
  const lower = value.toLowerCase();
  const hex = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(lower);
  return hex === null ? null : `#${hex[1]}`;
}

export function reduceTools(state: ToolsState, action: ToolsAction): ToolsState {
  switch (action.type) {
    case 'tool': {
      const availability = toolAvailability(action.tool, state);
      if (!availability.enabled) return { ...state, notice: availability.reason ?? null };
      if (action.tool === state.tool && state.notice === null) return state;
      const keepSelection = action.tool === 'select' || action.tool === 'lasso';
      return { ...state, tool: action.tool, selection: keepSelection ? state.selection : null, notice: null };
    }
    case 'escape':
      return { ...state, tool: 'select', selection: null, notice: null };
    case 'pen-seen':
      return state.penSeen ? state : { ...state, penSeen: true, notice: state.notice === VIEW_ONLY_MESSAGE ? null : state.notice };
    case 'finger-or-mouse': {
      if (state.fingerOrMouse === action.on) return state;
      const next = { ...state, fingerOrMouse: action.on };
      // Turning the toggle off while an ink tool needs it (and no pen was seen) drops back to Select.
      if (!action.on && isInkTool(state.tool) && !toolAvailability(state.tool, next).enabled) return { ...next, tool: 'select', selection: null };
      return { ...next, notice: next.notice === VIEW_ONLY_MESSAGE ? null : next.notice };
    }
    case 'writable': {
      if (state.writable === action.writable) return state;
      const next = { ...state, writable: action.writable };
      // A layer that stopped being writable ends the writing tool: nothing is lost, the owner is back in Select.
      return action.writable || state.tool === 'select' ? next : { ...next, tool: 'select', selection: null };
    }
    case 'select':
      return { ...state, selection: action.ids.length === 0 ? null : { pageIndex: action.pageIndex, ids: [...action.ids] } };
    case 'clear-selection':
      return state.selection === null ? state : { ...state, selection: null };
    case 'color': {
      const color = toAnnotationColor(action.color);
      return color === null || state.colors[action.group] === color ? state : { ...state, colors: { ...state.colors, [action.group]: color } };
    }
    case 'font-size': {
      const size = Math.round(action.size);
      if (!Number.isFinite(size) || size < ANNOTATION_LIMITS.minFontSize || size > ANNOTATION_LIMITS.maxFontSize || size === state.fontSize) return state;
      return { ...state, fontSize: size };
    }
  }
}

/** A small store over the reducer: the one object a host holds. Listeners run synchronously with the new state and the previous one. */
export class AnnotationToolState {
  private current: ToolsState;
  private readonly listeners = new Set<(state: ToolsState, previous: ToolsState) => void>();

  constructor(initial: Partial<ToolsState> = {}) {
    this.current = { ...INITIAL_TOOLS_STATE, ...initial };
  }

  get(): ToolsState {
    return this.current;
  }

  dispatch(action: ToolsAction): ToolsState {
    const previous = this.current;
    const next = reduceTools(previous, action);
    if (next !== previous) {
      this.current = next;
      for (const listener of [...this.listeners]) listener(next, previous);
    }
    return next;
  }

  subscribe(listener: (state: ToolsState, previous: ToolsState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
