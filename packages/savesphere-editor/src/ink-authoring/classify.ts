/**
 * Input classification for ink authoring (PD-221): pure functions, no DOM. Which pointers may ink, which are palms, which
 * pen buttons act as the eraser, and how pen presence is tracked for palm rejection.
 *
 * Pointer Events button map used here (Pointer Events 3, as Chromium on Windows reports a pen):
 *   `buttons` bit 1  contact (pen tip, primary mouse button, a touch)
 *   `buttons` bit 2  the pen's barrel button (a mouse's secondary button)
 *   `buttons` bit 32 the pen's eraser end; `button` is 5 on the pointerdown that starts an eraser-end contact
 */
import type { PenActivity } from './types.js';

export type PointerKind = 'pen' | 'touch' | 'mouse';

/** The tools of the toolbar. `eraser` removes whole strokes, `partial-eraser` cuts them where the eraser passes. */
export type InkToolName = 'pen' | 'highlighter' | 'eraser' | 'partial-eraser' | 'lasso';

export const INK_TOOL_NAMES: readonly InkToolName[] = Object.freeze(['pen', 'highlighter', 'eraser', 'partial-eraser', 'lasso']);
export const isDrawingTool = (tool: InkToolName): tool is 'pen' | 'highlighter' => tool === 'pen' || tool === 'highlighter';

export const BUTTON_CONTACT = 1;
export const BUTTON_BARREL = 2;
export const BUTTON_ERASER_BIT = 32;
export const POINTER_BUTTON_ERASER = 5;

/** The pointer fields the classifiers read; a DOM `PointerEvent` satisfies it. */
export interface PointerLike {
  readonly pointerType: string;
  readonly buttons: number;
  readonly button: number;
  readonly pointerId?: number;
  readonly isPrimary?: boolean;
}

/** `pen`, `touch` or `mouse`. An unknown or empty pointer type is treated as a mouse (the most restrictive pointer that can still draw). */
export function pointerKind(pointerType: string): PointerKind {
  return pointerType === 'pen' ? 'pen' : pointerType === 'touch' ? 'touch' : 'mouse';
}

export const isPenPointer = (e: Pick<PointerLike, 'pointerType'>): boolean => e.pointerType === 'pen';

export interface PenModifiers {
  /** The pen's eraser end (`buttons` bit 32 or `button` 5). */
  readonly eraserEnd: boolean;
  /** The barrel button is held (`buttons` bit 2, pen only: on a mouse that bit is the right button). */
  readonly barrel: boolean;
}

export function penModifiers(e: Pick<PointerLike, 'pointerType' | 'buttons' | 'button'>): PenModifiers {
  if (e.pointerType !== 'pen') return { eraserEnd: false, barrel: false };
  return {
    eraserEnd: (e.buttons & BUTTON_ERASER_BIT) !== 0 || e.button === POINTER_BUTTON_ERASER,
    barrel: (e.buttons & BUTTON_BARREL) !== 0,
  };
}

/**
 * The tool that acts for a gesture. The eraser end and the barrel button are a temporary eraser: the stroke eraser, or the
 * partial eraser when that is the selected one. Any other selected tool is replaced for the length of the gesture.
 */
export function effectiveTool(selected: InkToolName, modifiers: PenModifiers): InkToolName {
  if (!modifiers.eraserEnd && !modifiers.barrel) return selected;
  return selected === 'partial-eraser' ? 'partial-eraser' : 'eraser';
}

/** Whether this kind of pointer creates ink at all: a pen always, touch and mouse only with the per-device "Draw with finger or mouse" toggle. */
export const inkInputAllowed = (kind: PointerKind, drawWithFingerOrMouse: boolean): boolean => kind === 'pen' || drawWithFingerOrMouse;

/** Palm rejection: a touch is a palm while a pen is down or hovering. Other pointer kinds are never rejected. */
export const isPalm = (kind: PointerKind, penActive: boolean): boolean => kind === 'touch' && penActive;

export interface InputContext {
  readonly kind: PointerKind;
  readonly buttons: number;
  readonly button: number;
  /** The per-device toggle (default off). */
  readonly drawWithFingerOrMouse: boolean;
  /** A pen is down or hovering (`isPenActive`). */
  readonly penActive: boolean;
  /** Touch pointers already down besides this one. */
  readonly otherTouches?: number;
  /** `PointerEvent.isPrimary`; a secondary touch is a second finger. */
  readonly isPrimary?: boolean;
}

export type InputDecision =
  /** Start an ink gesture. `modifiers` says whether the eraser end or barrel button asked for the eraser. */
  | { readonly action: 'ink'; readonly modifiers: PenModifiers }
  /** Drop the pointer for drawing (a palm), and do not let the page react to it either. */
  | { readonly action: 'ignore'; readonly reason: 'palm' }
  /** Not ours: leave the pointer to the page (no `preventDefault`), so scroll, pinch and text selection work. */
  | { readonly action: 'page'; readonly reason: 'view-only' | 'multi-touch' | 'secondary-button' };

const NO_MODIFIERS: PenModifiers = Object.freeze({ eraserEnd: false, barrel: false });

/** Decide what a pointerdown is: ink, a palm to ignore, or the page's. */
export function decideInput(ctx: InputContext): InputDecision {
  if (ctx.kind === 'pen') return { action: 'ink', modifiers: penModifiers({ pointerType: 'pen', buttons: ctx.buttons, button: ctx.button }) };
  // A palm beside the pen is dropped before anything else, whether or not touch may draw: it must not scroll the page either.
  if (isPalm(ctx.kind, ctx.penActive)) return { action: 'ignore', reason: 'palm' };
  if (!inkInputAllowed(ctx.kind, ctx.drawWithFingerOrMouse)) return { action: 'page', reason: 'view-only' };
  if (ctx.kind === 'touch') {
    // A second finger turns the gesture into the page's pan and zoom.
    if ((ctx.otherTouches ?? 0) > 0 || ctx.isPrimary === false) return { action: 'page', reason: 'multi-touch' };
    return { action: 'ink', modifiers: NO_MODIFIERS };
  }
  // A mouse inks with the primary button only; the others are the page's (context menu, middle-click scroll).
  if (ctx.button !== 0 || (ctx.buttons & BUTTON_CONTACT) === 0) return { action: 'page', reason: 'secondary-button' };
  return { action: 'ink', modifiers: NO_MODIFIERS };
}

/**
 * Pen presence, as a pure reducer so it is testable without a clock or a DOM.
 *
 * A pen is "active" while it is down, and for `PEN_HOVER_TIMEOUT_MS` after any pen event (hover reports stop when the pen is still,
 * so the timeout covers a pen held motionless above the screen). Leaving the window shortens that to `PEN_LEAVE_GRACE_MS`,
 * which still covers a palm that lands just as the pen lifts away.
 */
export const PEN_HOVER_TIMEOUT_MS = 1200;
export const PEN_LEAVE_GRACE_MS = 400;

export type PenEventKind = 'down' | 'up' | 'cancel' | 'hover' | 'leave';

export const initialPenActivity = (): PenActivity => ({ downIds: [], hoverUntil: 0 });

export function reducePenActivity(state: PenActivity, event: PenEventKind, pointerId: number, now: number): PenActivity {
  const without = state.downIds.filter(id => id !== pointerId);
  switch (event) {
    case 'down':
      return { downIds: [...without, pointerId], hoverUntil: now + PEN_HOVER_TIMEOUT_MS };
    case 'up':
    case 'cancel':
      return { downIds: without, hoverUntil: now + PEN_HOVER_TIMEOUT_MS };
    case 'hover':
      return { downIds: state.downIds, hoverUntil: now + PEN_HOVER_TIMEOUT_MS };
    case 'leave':
      return { downIds: without, hoverUntil: now + PEN_LEAVE_GRACE_MS };
  }
}

export const isPenActive = (state: PenActivity, now: number): boolean => state.downIds.length > 0 || now < state.hoverUntil;
export const isPenDown = (state: PenActivity): boolean => state.downIds.length > 0;
