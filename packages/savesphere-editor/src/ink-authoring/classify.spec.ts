import { describe, expect, it } from 'vitest';
import {
  BUTTON_BARREL,
  BUTTON_CONTACT,
  BUTTON_ERASER_BIT,
  PEN_HOVER_TIMEOUT_MS,
  PEN_LEAVE_GRACE_MS,
  decideInput,
  effectiveTool,
  initialPenActivity,
  inkInputAllowed,
  isDrawingTool,
  isPalm,
  isPenActive,
  isPenDown,
  isPenPointer,
  penModifiers,
  pointerKind,
  reducePenActivity,
  INK_TOOL_NAMES,
  type InputContext,
} from './classify.js';
import { CONTRAST_WARN_BELOW, contrastRatio, contrastWarning, over, parseCssColor, relativeLuminance } from './contrast.js';
import { coalescedSamples, inkPointFromSample, normalisePressure, predictedSamples, tiltAndOrientation } from './pointer-samples.js';

const ctx = (over: Partial<InputContext> = {}): InputContext => ({ kind: 'pen', buttons: 1, button: 0, drawWithFingerOrMouse: false, penActive: false, otherTouches: 0, isPrimary: true, ...over });

describe('pointer classification', () => {
  it('names the pointer kind, treating anything unknown as a mouse', () => {
    expect(pointerKind('pen')).toBe('pen');
    expect(pointerKind('touch')).toBe('touch');
    expect(pointerKind('mouse')).toBe('mouse');
    expect(pointerKind('')).toBe('mouse');
    expect(pointerKind('laser')).toBe('mouse');
    expect(isPenPointer({ pointerType: 'pen' })).toBe(true);
    expect(isPenPointer({ pointerType: 'touch' })).toBe(false);
  });

  it('reads the eraser end (buttons bit 32 or button 5) and the barrel button (bit 2) from a pen only', () => {
    expect(penModifiers({ pointerType: 'pen', buttons: BUTTON_CONTACT, button: 0 })).toEqual({ eraserEnd: false, barrel: false });
    expect(penModifiers({ pointerType: 'pen', buttons: BUTTON_ERASER_BIT, button: 5 })).toEqual({ eraserEnd: true, barrel: false });
    expect(penModifiers({ pointerType: 'pen', buttons: BUTTON_CONTACT | BUTTON_ERASER_BIT, button: 0 }).eraserEnd).toBe(true);
    expect(penModifiers({ pointerType: 'pen', buttons: 0, button: 5 }).eraserEnd).toBe(true);
    expect(penModifiers({ pointerType: 'pen', buttons: BUTTON_CONTACT | BUTTON_BARREL, button: 0 })).toEqual({ eraserEnd: false, barrel: true });
    // On a mouse bit 2 is the right button and bit 32 is nothing: never an eraser.
    expect(penModifiers({ pointerType: 'mouse', buttons: BUTTON_BARREL, button: 2 })).toEqual({ eraserEnd: false, barrel: false });
    expect(penModifiers({ pointerType: 'touch', buttons: BUTTON_ERASER_BIT, button: 5 })).toEqual({ eraserEnd: false, barrel: false });
  });

  it('turns the eraser end and barrel into a temporary eraser for every selected tool, keeping the partial eraser', () => {
    const none = { eraserEnd: false, barrel: false };
    for (const tool of INK_TOOL_NAMES) {
      expect(effectiveTool(tool, none)).toBe(tool);
      const expected = tool === 'partial-eraser' ? 'partial-eraser' : 'eraser';
      expect(effectiveTool(tool, { eraserEnd: true, barrel: false })).toBe(expected);
      expect(effectiveTool(tool, { eraserEnd: false, barrel: true })).toBe(expected);
      expect(effectiveTool(tool, { eraserEnd: true, barrel: true })).toBe(expected);
    }
    expect(isDrawingTool('pen') && isDrawingTool('highlighter')).toBe(true);
    expect(['eraser', 'partial-eraser', 'lasso'].some(t => isDrawingTool(t as never))).toBe(false);
  });

  it('lets a pen always ink and touch or mouse only with the toggle', () => {
    expect(inkInputAllowed('pen', false)).toBe(true);
    expect(inkInputAllowed('touch', false)).toBe(false);
    expect(inkInputAllowed('mouse', false)).toBe(false);
    expect(inkInputAllowed('touch', true)).toBe(true);
    expect(inkInputAllowed('mouse', true)).toBe(true);
  });

  it('rejects a touch as a palm only while a pen is active', () => {
    expect(isPalm('touch', true)).toBe(true);
    expect(isPalm('touch', false)).toBe(false);
    expect(isPalm('mouse', true)).toBe(false);
    expect(isPalm('pen', true)).toBe(false);
  });

  describe('decideInput', () => {
    it('inks with a pen whatever the toggle, carrying the pen modifiers', () => {
      for (const toggle of [false, true]) {
        expect(decideInput(ctx({ drawWithFingerOrMouse: toggle }))).toMatchObject({ action: 'ink', modifiers: { eraserEnd: false, barrel: false } });
      }
      expect(decideInput(ctx({ buttons: BUTTON_ERASER_BIT, button: 5 }))).toMatchObject({ action: 'ink', modifiers: { eraserEnd: true } });
      expect(decideInput(ctx({ buttons: BUTTON_CONTACT | BUTTON_BARREL }))).toMatchObject({ action: 'ink', modifiers: { barrel: true } });
    });

    it('leaves touch and mouse to the page when the toggle is off', () => {
      expect(decideInput(ctx({ kind: 'touch' }))).toEqual({ action: 'page', reason: 'view-only' });
      expect(decideInput(ctx({ kind: 'mouse' }))).toEqual({ action: 'page', reason: 'view-only' });
    });

    it('inks with a finger or the primary mouse button when the toggle is on', () => {
      expect(decideInput(ctx({ kind: 'touch', drawWithFingerOrMouse: true })).action).toBe('ink');
      expect(decideInput(ctx({ kind: 'mouse', drawWithFingerOrMouse: true })).action).toBe('ink');
    });

    it('leaves the secondary and middle mouse buttons, and a move-only mouse, to the page', () => {
      expect(decideInput(ctx({ kind: 'mouse', drawWithFingerOrMouse: true, button: 2, buttons: 2 }))).toEqual({ action: 'page', reason: 'secondary-button' });
      expect(decideInput(ctx({ kind: 'mouse', drawWithFingerOrMouse: true, button: 1, buttons: 4 }))).toEqual({ action: 'page', reason: 'secondary-button' });
      expect(decideInput(ctx({ kind: 'mouse', drawWithFingerOrMouse: true, button: 0, buttons: 0 }))).toEqual({ action: 'page', reason: 'secondary-button' });
    });

    it('ignores a touch while the pen is down or hovering, with the toggle on or off', () => {
      for (const toggle of [false, true]) expect(decideInput(ctx({ kind: 'touch', penActive: true, drawWithFingerOrMouse: toggle }))).toEqual({ action: 'ignore', reason: 'palm' });
      // A mouse is not a palm.
      expect(decideInput(ctx({ kind: 'mouse', penActive: true, drawWithFingerOrMouse: true })).action).toBe('ink');
    });

    it('hands a second finger to the page for pan and zoom, and never preventDefaults it', () => {
      expect(decideInput(ctx({ kind: 'touch', drawWithFingerOrMouse: true, otherTouches: 1 }))).toEqual({ action: 'page', reason: 'multi-touch' });
      expect(decideInput(ctx({ kind: 'touch', drawWithFingerOrMouse: true, isPrimary: false }))).toEqual({ action: 'page', reason: 'multi-touch' });
    });
  });
});

describe('pen presence', () => {
  it('is active while a pen is down, and for the hover timeout after any pen event', () => {
    let s = initialPenActivity();
    expect(isPenActive(s, 0)).toBe(false);
    s = reducePenActivity(s, 'hover', 1, 1000);
    expect(isPenActive(s, 1000)).toBe(true);
    expect(isPenActive(s, 1000 + PEN_HOVER_TIMEOUT_MS - 1)).toBe(true);
    expect(isPenActive(s, 1000 + PEN_HOVER_TIMEOUT_MS)).toBe(false);
    expect(isPenDown(s)).toBe(false);
    s = reducePenActivity(s, 'down', 1, 5000);
    expect(isPenDown(s)).toBe(true);
    expect(isPenActive(s, 5000 + 10 * PEN_HOVER_TIMEOUT_MS)).toBe(true);
    s = reducePenActivity(s, 'up', 1, 9000);
    expect(isPenDown(s)).toBe(false);
    expect(isPenActive(s, 9000 + PEN_HOVER_TIMEOUT_MS - 1)).toBe(true);
    expect(isPenActive(s, 9000 + PEN_HOVER_TIMEOUT_MS)).toBe(false);
  });

  it('shortens the hover to a grace period when the pen leaves, and tracks several pens by ID', () => {
    let s = reducePenActivity(initialPenActivity(), 'down', 1, 0);
    s = reducePenActivity(s, 'down', 2, 10);
    s = reducePenActivity(s, 'cancel', 1, 20);
    expect(isPenDown(s)).toBe(true);
    s = reducePenActivity(s, 'leave', 2, 100);
    expect(isPenDown(s)).toBe(false);
    expect(isPenActive(s, 100 + PEN_LEAVE_GRACE_MS - 1)).toBe(true);
    expect(isPenActive(s, 100 + PEN_LEAVE_GRACE_MS)).toBe(false);
  });
});

describe('pointer samples', () => {
  const frame = { left: 100, top: 50, scaleX: 1, scaleY: 1 };

  it('maps client coordinates to container units, with the frame scale', () => {
    const p = inkPointFromSample({ clientX: 130, clientY: 90, pressure: 0.7, timeStamp: 1010 }, frame, 1000);
    expect(p).toMatchObject({ x: 30, y: 40, t: 10, pressure: 0.7, tilt: 0, orientation: 0 });
    const scaled = inkPointFromSample({ clientX: 130, clientY: 90, pressure: 0.7, timeStamp: 1000 }, { ...frame, scaleX: 0.5, scaleY: 2 }, 1000);
    expect(scaled).toMatchObject({ x: 15, y: 80 });
  });

  it('never lets time run backwards and rounds to integer milliseconds', () => {
    const p = inkPointFromSample({ clientX: 0, clientY: 0, pressure: 0.5, timeStamp: 1000.4 }, frame, 1000, 7);
    expect(p.t).toBe(7);
    expect(Number.isInteger(inkPointFromSample({ clientX: 0, clientY: 0, pressure: 0.5, timeStamp: 1012.6 }, frame, 1000).t)).toBe(true);
  });

  it('draws a pressure-less device (mouse, some touch) at mid pressure and clamps over-range pressure', () => {
    expect(normalisePressure(0)).toBe(0.5);
    expect(normalisePressure(NaN)).toBe(0.5);
    expect(normalisePressure(0.3)).toBe(0.3);
    expect(normalisePressure(3)).toBe(1);
  });

  it('derives tilt from the surface normal and the lean azimuth in 0..2PI', () => {
    expect(tiltAndOrientation(0, 0)).toEqual({ tilt: 0, orientation: 0 });
    const x = tiltAndOrientation(45, 0);
    expect(x.tilt).toBeCloseTo(Math.PI / 4, 5);
    expect(x.orientation).toBeCloseTo(0, 5);
    const y = tiltAndOrientation(0, -45);
    expect(y.orientation).toBeCloseTo(1.5 * Math.PI, 5);
    const flat = tiltAndOrientation(90, 90);
    expect(flat.tilt).toBeLessThanOrEqual(Math.PI / 2);
    expect(flat.orientation).toBeGreaterThanOrEqual(0);
    expect(flat.orientation).toBeLessThan(2 * Math.PI);
  });

  it('reads the coalesced events of every move, or the event itself where there are none', () => {
    const a = { clientX: 1, clientY: 1, pressure: 0.5, timeStamp: 1 };
    const b = { ...a, clientX: 2 };
    expect(coalescedSamples({ ...b, getCoalescedEvents: () => [a, b] })).toEqual([a, b]);
    const bare = { ...b };
    expect(coalescedSamples(bare)).toEqual([bare]);
    expect(coalescedSamples({ ...b, getCoalescedEvents: () => [] })).toHaveLength(1);
    expect(predictedSamples({})).toEqual([]);
    expect(predictedSamples({ getPredictedEvents: () => [a] })).toEqual([a]);
  });
});

describe('contrast', () => {
  it('parses hex, rgb() and named colours, and refuses the rest', () => {
    expect(parseCssColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseCssColor('#ffe60066')).toMatchObject({ r: 255, g: 230, b: 0 });
    expect(parseCssColor('#ffe60066')!.a).toBeCloseTo(0.4, 2);
    expect(parseCssColor('rgb(10, 20, 30)')).toEqual({ r: 10, g: 20, b: 30, a: 1 });
    expect(parseCssColor('rgb(10 20 30 / 50%)')).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
    expect(parseCssColor('rgba(0,0,0,0.25)')).toEqual({ r: 0, g: 0, b: 0, a: 0.25 });
    expect(parseCssColor('White')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseCssColor('oklch(0.5 0.1 20)')).toBeNull();
    expect(parseCssColor('#12')).toBeNull();
    expect(parseCssColor('rgb(1,2)')).toBeNull();
  });

  it('computes the WCAG ratio (black on white is 21, equal colours are 1)', () => {
    const black = { r: 0, g: 0, b: 0 };
    const white = { r: 255, g: 255, b: 255 };
    expect(contrastRatio(black, white)).toBeCloseTo(21, 5);
    expect(contrastRatio(white, black)).toBeCloseTo(21, 5);
    expect(contrastRatio(white, white)).toBeCloseTo(1, 5);
    expect(relativeLuminance(white)).toBeCloseTo(1, 5);
    expect(over({ r: 255, g: 0, b: 0, a: 0.5 }, white)).toEqual({ r: 255, g: 127.5, b: 127.5, a: 1 });
  });

  it('warns under 3:1, never for auto, and judges a translucent colour as it looks over the background', () => {
    expect(CONTRAST_WARN_BELOW).toBe(3);
    expect(contrastWarning('auto', '#ffffff')).toBeNull();
    expect(contrastWarning('#000000', '#ffffff')).toBeNull();
    expect(contrastWarning('#ffffff', '#ffffff')?.ratio).toBeCloseTo(1, 5);
    expect(contrastWarning('#767676', 'rgb(255, 255, 255)')).toBeNull(); // 4.5:1
    expect(contrastWarning('#bbbbbb', '#ffffff')?.threshold).toBe(3);
    expect(contrastWarning('#222222', '#111111')).not.toBeNull(); // dark ink on a dark theme
    expect(contrastWarning('#ffffff', '#111111')).toBeNull();
    // The default highlighter yellow (40 % alpha) over a light background is low contrast; the same ink is invisible against a yellow page.
    expect(contrastWarning('#ffe60066', '#ffffff')).not.toBeNull();
    expect(contrastWarning('#ffe600', '#fff3a0')).not.toBeNull();
  });

  it('gives no verdict for a background it cannot read or one that is transparent', () => {
    expect(contrastWarning('#ffffff', 'oklch(1 0 0)')).toBeNull();
    expect(contrastWarning('#ffffff', 'transparent')).toBeNull();
    expect(contrastWarning('#nope', '#ffffff')).toBeNull();
  });
});
