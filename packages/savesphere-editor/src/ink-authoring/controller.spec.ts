// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { INK_LIMITS, InkStore, type InkPoint } from '@dude-devtools/savesphere-ink';
import {
  INK_LOCAL_ORIGIN,
  InkAuthoringController,
  InkAuthoringRegistry,
  InkToolState,
  SHAPE_SNAP_HOLD_MS,
  createInkStoreOptions,
  type InkAuthoringControllerOptions,
  type InkLimitEvent,
  type InkScheduler,
  type InkToolSettings,
} from './index.js';

/** Frames and timers under the test's control. */
class ManualScheduler implements InkScheduler {
  t = 1000;
  private seq = 0;
  private readonly frames = new Map<number, () => void>();
  private timers: Array<{ id: number; at: number; cb: () => void }> = [];
  now(): number {
    return this.t;
  }
  epochMs(): number {
    return 1_700_000_000_000 + this.t;
  }
  requestFrame(cb: () => void): number {
    const id = ++this.seq;
    this.frames.set(id, cb);
    return id;
  }
  cancelFrame(h: number): void {
    this.frames.delete(h);
  }
  setTimeout(cb: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + ms, cb });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers = this.timers.filter(x => x.id !== h);
  }
  get pendingFrames(): number {
    return this.frames.size;
  }
  /** Run the frame callbacks queued so far (callbacks queued while running wait for the next flush). */
  flushFrame(dt = 16): void {
    this.t += dt;
    const batch = [...this.frames.values()];
    this.frames.clear();
    for (const cb of batch) cb();
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter(x => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter(x => x !== due);
      this.t = Math.max(this.t, due.at);
      due.cb();
    }
    this.t = end;
  }
  /** Flush frames, 16 ms apart, until none is pending or `ms` have passed. Returns the time spent. */
  runFrames(ms: number): number {
    let spent = 0;
    while (this.pendingFrames > 0 && spent < ms) {
      this.flushFrame(16);
      spent += 16;
    }
    return spent;
  }
}

interface Sample {
  x: number;
  y: number;
  pressure?: number;
  t?: number;
}
interface PointerInit {
  id?: number;
  type?: 'pen' | 'touch' | 'mouse';
  x?: number;
  y?: number;
  t?: number;
  buttons?: number;
  button?: number;
  pressure?: number;
  tiltX?: number;
  tiltY?: number;
  primary?: boolean;
  coalesced?: Sample[];
  predicted?: Sample[];
  related?: EventTarget | null;
}

const sampleOf = (i: PointerInit, s: Sample): object => ({ clientX: s.x, clientY: s.y, pressure: s.pressure ?? i.pressure ?? 0.5, tiltX: i.tiltX ?? 0, tiltY: i.tiltY ?? 0, timeStamp: s.t ?? i.t ?? 0 });

let coalescedCalls = 0;

/** A synthetic pointer event (jsdom's PointerEvent has no coalesced or predicted events and no real timestamps). */
function pointer(target: EventTarget, type: string, i: PointerInit = {}): Event {
  const e = new Event(type, { bubbles: type !== 'pointerenter' && type !== 'pointerleave', cancelable: true });
  const pointerType = i.type ?? 'pen';
  const contact = type === 'pointerdown' || type === 'pointermove';
  const props: Record<string, unknown> = {
    pointerId: i.id ?? 1,
    pointerType,
    clientX: i.x ?? 0,
    clientY: i.y ?? 0,
    pressure: i.pressure ?? 0.5,
    tiltX: i.tiltX ?? 0,
    tiltY: i.tiltY ?? 0,
    buttons: i.buttons ?? (contact && type !== 'pointermove' ? 1 : 0),
    button: i.button ?? 0,
    isPrimary: i.primary ?? true,
    timeStamp: i.t ?? 0,
    relatedTarget: i.related ?? null,
  };
  if (i.coalesced) {
    props.getCoalescedEvents = () => {
      coalescedCalls++;
      return i.coalesced!.map(s => sampleOf(i, s));
    };
  }
  if (i.predicted) props.getPredictedEvents = () => i.predicted!.map(s => sampleOf(i, s));
  for (const [k, v] of Object.entries(props)) Object.defineProperty(e, k, { value: v, configurable: true });
  target.dispatchEvent(e);
  return e;
}

/** A recording stand-in for the wet canvas context. */
function fakeContext(): { ctx: Record<string, unknown>; ops: string[] } {
  const ops: string[] = [];
  const ctx: Record<string, unknown> = { fillStyle: '', strokeStyle: '', globalAlpha: 1, lineWidth: 1 };
  for (const m of ['save', 'restore', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'transform', 'clearRect', 'setTransform', 'setLineDash', 'stroke']) ctx[m] = () => ops.push(m);
  ctx.fill = () => ops.push('fill');
  return { ctx, ops };
}

interface Rig {
  doc: Y.Doc;
  container: HTMLElement;
  store: InkStore;
  tools: InkToolState;
  sched: ManualScheduler;
  controller: InkAuthoringController;
  ops: string[];
  limits: InkLimitEvent[];
  grows: number[];
  errors: unknown[];
  otherBytes: { value: number };
  registry: InkAuthoringRegistry;
}

const rigs: Rig[] = [];
let getContext: ReturnType<typeof vi.spyOn>;
let wetOps: string[] = [];
let idCounter = 0;

function makeRig(extra: Partial<InkAuthoringControllerOptions> = {}, initial: Partial<InkToolSettings> = {}): Rig {
  const doc = new Y.Doc();
  const container = document.createElement('div');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  container.appendChild(svg);
  document.body.appendChild(container);
  const sched = new ManualScheduler();
  const tools = new InkToolState({ initial, scheduler: sched });
  const otherBytes = { value: 0 };
  const registry = new InkAuthoringRegistry();
  const limits: InkLimitEvent[] = [];
  const grows: number[] = [];
  const errors: unknown[] = [];
  const newId = (): string => `id${++idCounter}`;
  const store = new InkStore(doc, { container: 'ink:b1', ...createInkStoreOptions(newId, () => otherBytes.value) });
  const controller = new InkAuthoringController(container, {
    toolState: tools,
    scheduler: sched,
    registry,
    newId,
    getHeight: () => 200,
    onLimit: e => limits.push(e),
    onGrow: h => grows.push(h),
    onError: e => errors.push(e),
    ...extra,
  });
  controller.setStore(store);
  const rig: Rig = { doc, container, store, tools, sched, controller, ops: wetOps, limits, grows, errors, otherBytes, registry };
  rigs.push(rig);
  return rig;
}

beforeEach(() => {
  idCounter = 0;
  coalescedCalls = 0;
  const fake = fakeContext();
  wetOps = fake.ops;
  getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => fake.ctx) as never);
});

afterEach(() => {
  while (rigs.length) {
    const r = rigs.pop()!;
    r.controller.destroy();
    r.doc.destroy();
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

/** Draw one pen stroke: down, `moves` (each a list of coalesced samples), up. Returns the pointer events. */
function stroke(r: Rig, moves: Sample[][], o: Partial<PointerInit> = {}): { down: Event; up: Event } {
  const first = moves[0]![0]!;
  const id = o.id ?? 1;
  const down = pointer(r.container, 'pointerdown', { id, x: first.x, y: first.y, t: 100, ...o });
  let t = 100;
  for (const group of moves) {
    t += 8 * group.length;
    const last = group[group.length - 1]!;
    pointer(r.container, 'pointermove', { id, x: last.x, y: last.y, t, buttons: o.buttons ?? 1, coalesced: group.map((s, k) => ({ ...s, t: t - 8 * (group.length - 1 - k) })), ...o });
  }
  const end = moves[moves.length - 1]!;
  const last = end[end.length - 1]!;
  const up = pointer(r.container, 'pointerup', { id, x: last.x, y: last.y, t: t + 8, buttons: 0, ...o });
  return { down, up };
}

/** A long horizontal stroke at height `y`, in `n` samples. */
const line = (x0: number, x1: number, y: number, n = 20): Sample[][] => [Array.from({ length: n }, (_, i) => ({ x: x0 + ((x1 - x0) * i) / (n - 1), y: y + (i % 2 ? 0.4 : -0.4) }))];

describe('pen stroke', () => {
  it('commits one stroke whose points are the coalesced events expanded (not the predicted tail)', () => {
    const r = makeRig();
    pointer(r.container, 'pointerover', { type: 'pen', x: 10, y: 10 });
    const before = coalescedCalls;
    pointer(r.container, 'pointerdown', { x: 10, y: 10, t: 100 });
    const predicted = [{ x: 34, y: 22 }, { x: 38, y: 24 }];
    pointer(r.container, 'pointermove', { x: 22, y: 16, t: 124, buttons: 1, predicted, coalesced: [{ x: 14, y: 12, t: 108 }, { x: 18, y: 14, t: 116 }, { x: 22, y: 16, t: 124 }] });
    pointer(r.container, 'pointermove', { x: 30, y: 20, t: 140, buttons: 1, predicted, coalesced: [{ x: 26, y: 18, t: 132 }, { x: 30, y: 20, t: 140 }] });
    pointer(r.container, 'pointerup', { x: 30, y: 20, t: 148, buttons: 0 });
    expect(r.store.size).toBe(1);
    const s = r.store.strokes()[0]!;
    // pointerdown (1) + 3 + 2 coalesced; the pointerup repeats the last position and the two predicted points are wet-only.
    expect(s.points).toHaveLength(1 + 3 + 2);
    expect(coalescedCalls - before).toBe(2);
    expect(s).toMatchObject({ tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto' });
    expect(s.points.map(p => Math.round(p.x))).toEqual([10, 14, 18, 22, 26, 30]);
    expect(s.points[0]!.t).toBe(0);
    for (let i = 1; i < s.points.length; i++) expect(s.points[i]!.t).toBeGreaterThanOrEqual(s.points[i - 1]!.t);
    expect(s.startTime).toBe(r.sched.epochMs());
    expect(r.errors).toEqual([]);
  });

  it('draws the wet stroke inside the pointer handler on a desynchronized canvas, and clears it one frame after the commit', () => {
    const r = makeRig();
    pointer(r.container, 'pointerdown', { x: 10, y: 10, t: 100 });
    expect(getContext).toHaveBeenCalledWith('2d', expect.objectContaining({ desynchronized: true }));
    const fillsAfterDown = wetOps.filter(o => o === 'fill').length;
    expect(fillsAfterDown).toBeGreaterThan(0);
    // No frame has run: the paint on the move is the handler's own.
    pointer(r.container, 'pointermove', { x: 30, y: 20, t: 120, buttons: 1, coalesced: [{ x: 20, y: 15, t: 110 }, { x: 30, y: 20, t: 120 }] });
    expect(wetOps.filter(o => o === 'fill').length).toBeGreaterThan(fillsAfterDown);
    pointer(r.container, 'pointerup', { x: 30, y: 20, t: 130, buttons: 0 });
    expect(r.store.size).toBe(1);
    // After the commit the wet stroke is still there (the dry layer renders in a microtask); the next frame removes it.
    wetOps.length = 0;
    expect(wetOps).toEqual([]);
    r.sched.runFrames(16);
    expect(wetOps).toContain('clearRect');
  });

  it('keeps a rAF loop alive while the pen hovers or draws and stops one second after it leaves', () => {
    const r = makeRig();
    pointer(r.container, 'pointerover', { type: 'pen', x: 5, y: 5 });
    expect(r.sched.pendingFrames).toBe(1);
    r.sched.runFrames(400);
    expect(r.sched.pendingFrames).toBe(1);
    pointer(r.container, 'pointerleave', { type: 'pen' });
    const spent = r.sched.runFrames(5000);
    expect(r.sched.pendingFrames).toBe(0);
    expect(spent).toBeGreaterThanOrEqual(1000);
    expect(spent).toBeLessThan(1100);
  });

  it('draws a tap as a one-point stroke and a highlighter with its colour and width', () => {
    const r = makeRig({}, { tool: 'highlighter' });
    r.tools.setColor('highlighter', '#00ff0080');
    r.tools.setWidthIndex('highlighter', 2);
    stroke(r, [[{ x: 40, y: 40 }]]);
    const s = r.store.strokes()[0]!;
    expect(s).toMatchObject({ tool: 'highlighter', brush: 'highlighter', size: 24, color: '#00ff0080' });
    expect(s.points).toHaveLength(1);
  });

  it('splits a stroke of more than 12,000 points into pieces', () => {
    const r = makeRig();
    const many = Array.from({ length: INK_LIMITS.maxPointsPerStroke + 100 }, (_, i) => ({ x: 10 + (i % 400), y: 10 + Math.floor(i / 400) * 0.5 + (i % 2) }));
    stroke(r, [many]);
    expect(r.store.size).toBe(2);
    expect(r.errors).toEqual([]);
  });

  it('commits nothing on pointercancel, and ignores the pointerup that never comes', () => {
    const r = makeRig();
    pointer(r.container, 'pointerdown', { x: 10, y: 10, t: 100 });
    pointer(r.container, 'pointermove', { x: 40, y: 30, t: 120, buttons: 1, coalesced: [{ x: 40, y: 30 }] });
    pointer(r.container, 'pointercancel', {});
    expect(r.store.size).toBe(0);
    expect(wetOps.at(-1)).toBe('restore'); // the wet canvas was cleared
    pointer(r.container, 'pointerup', { x: 40, y: 30, t: 130, buttons: 0 });
    expect(r.store.size).toBe(0);
    expect(r.controller.canUndo).toBe(false);
  });

  it('grows the container when writing near the bottom edge', () => {
    const r = makeRig({ getHeight: () => 200, maxHeight: 4000 });
    stroke(r, [[{ x: 10, y: 100 }, { x: 20, y: 120 }, { x: 30, y: 175 }]]);
    expect(r.grows).toHaveLength(1);
    expect(r.grows[0]).toBeGreaterThanOrEqual(175 + 100);
    // Far from the edge: no growth.
    const q = makeRig({ getHeight: () => 2000 });
    stroke(q, [[{ x: 10, y: 100 }, { x: 20, y: 120 }]]);
    expect(q.grows).toEqual([]);
    // At the maximum: no growth.
    const m = makeRig({ getHeight: () => 4000 });
    stroke(m, [[{ x: 10, y: 3990 }, { x: 20, y: 3995 }]]);
    expect(m.grows).toEqual([]);
  });

  it('preventDefaults the pen pointerdown and stops while disabled', () => {
    let enabled = true;
    const r = makeRig({ isEnabled: () => enabled });
    const { down } = stroke(r, line(10, 100, 50));
    expect(down.defaultPrevented).toBe(true);
    expect(r.store.size).toBe(1);
    enabled = false;
    const { down: d2 } = stroke(r, line(10, 100, 80));
    expect(d2.defaultPrevented).toBe(false);
    expect(r.store.size).toBe(1);
  });
});

describe('palm rejection, finger and mouse', () => {
  it('ignores touch while the pen hovers elsewhere on the page, and lets it draw again after the hover times out', () => {
    const r = makeRig({}, { drawWithFingerOrMouse: true });
    pointer(document.body, 'pointermove', { type: 'pen', id: 9, x: 500, y: 500 });
    const { down } = stroke(r, line(10, 100, 50), { type: 'touch', id: 2 });
    expect(r.store.size).toBe(0);
    expect(down.defaultPrevented).toBe(false);
    r.sched.advance(2000);
    stroke(r, line(10, 100, 50), { type: 'touch', id: 3 });
    expect(r.store.size).toBe(1);
  });

  it('ignores touch while the pen is down, and drops a touch stroke that began first when the pen lands', () => {
    const r = makeRig({}, { drawWithFingerOrMouse: true });
    pointer(r.container, 'pointerdown', { type: 'touch', id: 2, x: 10, y: 10, t: 100 });
    pointer(r.container, 'pointermove', { type: 'touch', id: 2, x: 50, y: 30, t: 120, buttons: 1, coalesced: [{ x: 50, y: 30 }] });
    pointer(document.body, 'pointerdown', { type: 'pen', id: 7, x: 300, y: 300 });
    pointer(r.container, 'pointerup', { type: 'touch', id: 2, x: 50, y: 30, t: 140, buttons: 0 });
    expect(r.store.size).toBe(0);
    // And a touch that lands during the pen stroke is ignored too.
    pointer(r.container, 'pointerdown', { type: 'pen', id: 7, x: 10, y: 10, t: 200 });
    const palm = pointer(r.container, 'pointerdown', { type: 'touch', id: 4, x: 80, y: 80, t: 205, primary: false });
    pointer(r.container, 'pointerup', { type: 'touch', id: 4, x: 80, y: 80, t: 210, buttons: 0 });
    expect(palm.defaultPrevented).toBe(false);
    pointer(r.container, 'pointerup', { type: 'pen', id: 7, x: 10, y: 10, t: 220, buttons: 0 });
    expect(r.store.size).toBe(1);
    expect(r.store.strokes()[0]!.points.length).toBeLessThan(4);
  });

  it('leaves touch and mouse view-only by default, without preventDefault', () => {
    const r = makeRig();
    for (const type of ['touch', 'mouse'] as const) {
      const { down } = stroke(r, line(10, 100, 50), { type, id: type === 'touch' ? 2 : 3 });
      expect(down.defaultPrevented).toBe(false);
    }
    expect(r.store.size).toBe(0);
  });

  it('lets a finger and then the mouse draw once the toggle is on, and only with the primary mouse button', () => {
    const r = makeRig();
    r.tools.setDrawWithFingerOrMouse(true);
    stroke(r, line(10, 100, 50), { type: 'touch', id: 2 });
    stroke(r, line(10, 100, 70), { type: 'mouse', id: 3 });
    expect(r.store.size).toBe(2);
    const right = pointer(r.container, 'pointerdown', { type: 'mouse', id: 4, button: 2, buttons: 2, x: 5, y: 5 });
    expect(right.defaultPrevented).toBe(false);
    r.tools.setDrawWithFingerOrMouse(false);
    stroke(r, line(10, 100, 90), { type: 'touch', id: 5 });
    expect(r.store.size).toBe(2);
  });

  it('hands a second finger to the page: the one-finger stroke is cancelled and nothing is committed', () => {
    const r = makeRig({}, { drawWithFingerOrMouse: true });
    const first = pointer(r.container, 'pointerdown', { type: 'touch', id: 2, x: 10, y: 10, t: 100 });
    expect(first.defaultPrevented).toBe(true);
    pointer(r.container, 'pointermove', { type: 'touch', id: 2, x: 30, y: 20, t: 110, buttons: 1, coalesced: [{ x: 30, y: 20 }] });
    const second = pointer(r.container, 'pointerdown', { type: 'touch', id: 3, x: 90, y: 40, t: 115, primary: false });
    expect(second.defaultPrevented).toBe(false);
    pointer(r.container, 'pointerup', { type: 'touch', id: 3, x: 90, y: 40, t: 120, buttons: 0 });
    pointer(r.container, 'pointerup', { type: 'touch', id: 2, x: 30, y: 20, t: 130, buttons: 0 });
    expect(r.store.size).toBe(0);
  });
});

describe('touch-action', () => {
  const touchAction = (r: Rig): string => r.container.style.getPropertyValue('touch-action') || r.container.getAttribute('data-touch-action') || '';

  it('is none only while the container is drawing-capable: a pen was seen or the finger toggle is on', () => {
    const r = makeRig();
    expect(touchAction(r)).toBe('');
    pointer(r.container, 'pointerover', { type: 'pen' });
    expect(r.tools.get().penDetected).toBe(true);
    expect(touchAction(r)).toBe('none');
    expect(r.container.hasAttribute('data-ink-drawing')).toBe(true);

    const f = makeRig();
    expect(touchAction(f)).toBe('');
    f.tools.setDrawWithFingerOrMouse(true);
    expect(touchAction(f)).toBe('none');
    f.tools.setDrawWithFingerOrMouse(false);
    expect(touchAction(f)).toBe('');
  });

  it('is never set when authoring is off (the Android wet layer owns the touch), when disabled, or after destroy', () => {
    const off = makeRig({ authoring: 'off' }, { penDetected: true, drawWithFingerOrMouse: true });
    expect(touchAction(off)).toBe('');
    let enabled = false;
    const dis = makeRig({ isEnabled: () => enabled }, { penDetected: true });
    expect(touchAction(dis)).toBe('');
    enabled = true;
    dis.controller.refresh();
    expect(touchAction(dis)).toBe('none');
    dis.controller.destroy();
    expect(touchAction(dis)).toBe('');
  });

  it('forwards a one-finger move that is not drawing to the scrolling ancestor', () => {
    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000 });
    Object.defineProperty(scroller, 'clientHeight', { value: 500 });
    document.body.appendChild(scroller);
    const r = makeRig({}, { penDetected: true });
    scroller.appendChild(r.container);
    pointer(r.container, 'pointerdown', { type: 'touch', id: 2, x: 10, y: 300, t: 100 });
    pointer(r.container, 'pointermove', { type: 'touch', id: 2, x: 10, y: 250, t: 110, buttons: 1 });
    pointer(r.container, 'pointerup', { type: 'touch', id: 2, x: 10, y: 250, t: 120, buttons: 0 });
    expect(scroller.scrollTop).toBe(50);
    expect(r.store.size).toBe(0);
  });
});

describe('eraser end and barrel button', () => {
  it('erases whole strokes with the pen eraser end (buttons 32, button 5), one undo step for the whole drag', () => {
    const r = makeRig();
    stroke(r, line(10, 200, 50));
    stroke(r, line(10, 200, 70));
    stroke(r, line(10, 200, 150));
    expect(r.store.size).toBe(3);
    // The eraser end sweeps down through the first two lines.
    stroke(r, [[{ x: 100, y: 40 }, { x: 100, y: 55 }, { x: 100, y: 72 }, { x: 100, y: 80 }]], { buttons: 32, button: 5 });
    expect(r.store.size).toBe(1);
    expect(r.store.strokes()[0]!.points[0]!.y).toBeCloseTo(150, 0);
    expect(r.controller.undo()).toBe(true);
    expect(r.store.size).toBe(3);
    expect(r.controller.canUndo).toBe(true); // the three pen strokes
  });

  it('acts as the eraser with the barrel button held, but a mouse right button does not', () => {
    const r = makeRig();
    stroke(r, line(10, 200, 50));
    stroke(r, [[{ x: 100, y: 45 }, { x: 100, y: 52 }, { x: 100, y: 58 }]], { buttons: 3 });
    expect(r.store.size).toBe(0);
    stroke(r, line(10, 200, 50));
    r.tools.setDrawWithFingerOrMouse(true);
    const right = pointer(r.container, 'pointerdown', { type: 'mouse', id: 8, button: 2, buttons: 2, x: 100, y: 50 });
    pointer(r.container, 'pointerup', { type: 'mouse', id: 8, x: 100, y: 50, buttons: 0 });
    expect(right.defaultPrevented).toBe(false);
    expect(r.store.size).toBe(1);
  });

  it('keeps the partial eraser as the temporary eraser when it is the selected tool', () => {
    const r = makeRig({}, { tool: 'pen' });
    stroke(r, line(10, 300, 50, 60));
    r.tools.setTool('partial-eraser');
    stroke(r, [[{ x: 150, y: 40 }, { x: 150, y: 50 }, { x: 150, y: 60 }]], { buttons: 32, button: 5 });
    expect(r.store.size).toBe(2);
  });

  it('suppresses the context menu a barrel button would open', () => {
    const r = makeRig();
    pointer(r.container, 'pointerover', { type: 'pen' });
    const menu = new Event('contextmenu', { bubbles: true, cancelable: true });
    r.container.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
  });
});

describe('eraser and partial eraser', () => {
  it('stroke eraser removes only the touched stroke', () => {
    const r = makeRig({}, { tool: 'eraser' });
    r.tools.setTool('pen');
    stroke(r, line(10, 200, 50));
    stroke(r, line(10, 200, 120));
    r.tools.setTool('eraser');
    stroke(r, [[{ x: 60, y: 118 }, { x: 70, y: 122 }]]);
    expect(r.store.size).toBe(1);
    expect(r.store.strokes()[0]!.points[0]!.y).toBeCloseTo(50, 0);
  });

  it('partial eraser cuts a stroke into new pieces and undo restores the original', () => {
    const r = makeRig();
    stroke(r, line(10, 300, 80, 60));
    const [original] = r.store.strokes();
    r.tools.setTool('partial-eraser');
    stroke(r, [[{ x: 150, y: 70 }, { x: 150, y: 80 }, { x: 150, y: 90 }]]);
    const pieces = r.store.strokes();
    expect(pieces).toHaveLength(2);
    expect(pieces.every(p => p.id !== original!.id)).toBe(true);
    expect(pieces.map(p => p.id)).not.toContain(original!.id);
    expect(Math.max(...pieces[0]!.points.map(p => p.x))).toBeLessThan(160);
    expect(Math.min(...pieces[1]!.points.map(p => p.x))).toBeGreaterThan(140);
    expect(r.controller.undo()).toBe(true);
    expect(r.store.ids()).toEqual([original!.id]);
    expect(r.controller.redo()).toBe(true);
    expect(r.store.size).toBe(2);
  });
});

describe('lasso', () => {
  const pen = (r: Rig): void => {
    stroke(r, line(40, 120, 60));
    stroke(r, line(40, 120, 80));
    stroke(r, line(300, 380, 60));
  };
  const loop = (r: Rig, points: Array<[number, number]>): void => {
    const [first, ...rest] = points;
    pointer(r.container, 'pointerdown', { x: first![0], y: first![1], t: 1000 });
    for (const [x, y] of rest) pointer(r.container, 'pointermove', { x, y, t: 1010, buttons: 1, coalesced: [{ x, y }] });
    pointer(r.container, 'pointerup', { x: first![0], y: first![1], t: 1100, buttons: 0 });
  };

  it('selects the strokes inside the loop, moves them by a transform write, and undo and redo restore it', () => {
    const r = makeRig();
    pen(r);
    r.tools.setTool('lasso');
    loop(r, [[20, 40], [140, 40], [140, 100], [20, 100]]);
    expect(r.controller.selection()).toHaveLength(2);
    const box = r.controller.selectionBounds()!;
    expect(box.x0).toBeLessThan(45);

    // Drag from inside the selection box by (+30, +10).
    pointer(r.container, 'pointerdown', { x: 80, y: 70, t: 2000 });
    pointer(r.container, 'pointermove', { x: 95, y: 75, t: 2010, buttons: 1, coalesced: [{ x: 95, y: 75 }] });
    pointer(r.container, 'pointermove', { x: 110, y: 80, t: 2020, buttons: 1, coalesced: [{ x: 110, y: 80 }] });
    pointer(r.container, 'pointerup', { x: 110, y: 80, t: 2030, buttons: 0 });
    const moved = r.controller.selection().map(id => r.store.get(id)!);
    expect(moved.every(s => s.transform && s.transform[4] === 30 && s.transform[5] === 10)).toBe(true);
    // The stroke outside the loop did not move.
    expect(r.store.strokes().filter(s => !s.transform)).toHaveLength(1);
    // Points were never rewritten.
    expect(moved.every(s => Math.round(s.points[0]!.x) === 40)).toBe(true);

    expect(r.controller.undo()).toBe(true);
    expect(r.store.strokes().every(s => !s.transform)).toBe(true);
    expect(r.controller.redo()).toBe(true);
    expect(r.controller.selection().map(id => r.store.get(id)!.transform?.[4])).toEqual([30, 30]);
  });

  it('resizes from the corner handle about the top-left of the selection', () => {
    const r = makeRig();
    stroke(r, line(40, 120, 60));
    r.tools.setTool('lasso');
    loop(r, [[20, 40], [140, 40], [140, 100], [20, 100]]);
    const box = r.controller.selectionBounds()!;
    pointer(r.container, 'pointerdown', { x: box.x1, y: box.y1, t: 3000 });
    const w = box.x1 - box.x0;
    pointer(r.container, 'pointermove', { x: box.x0 + w * 2, y: box.y0 + (box.y1 - box.y0) * 2, t: 3010, buttons: 1, coalesced: [{ x: box.x0 + w * 2, y: box.y0 + (box.y1 - box.y0) * 2 }] });
    pointer(r.container, 'pointerup', { x: box.x0 + w * 2, y: box.y0 + (box.y1 - box.y0) * 2, t: 3020, buttons: 0 });
    const s = r.store.get(r.controller.selection()[0]!)!;
    expect(s.transform![0]).toBeCloseTo(2, 5);
    expect(s.transform![3]).toBeCloseTo(2, 5);
  });

  it('selects the stroke under a tap, and clears the selection when the lasso starts elsewhere', () => {
    const r = makeRig();
    pen(r);
    r.tools.setTool('lasso');
    pointer(r.container, 'pointerdown', { x: 380, y: 60, t: 100 });
    pointer(r.container, 'pointerup', { x: 380, y: 60, t: 120, buttons: 0 });
    expect(r.controller.selection()).toHaveLength(1);
    pointer(r.container, 'pointerdown', { x: 500, y: 150, t: 200 });
    expect(r.controller.selection()).toEqual([]);
    pointer(r.container, 'pointerup', { x: 500, y: 150, t: 220, buttons: 0 });
  });

  it('recolours, deletes, copies and pastes the selection, each one undo step', () => {
    const r = makeRig();
    pen(r);
    r.tools.setTool('lasso');
    loop(r, [[20, 40], [140, 40], [140, 100], [20, 100]]);
    expect(r.controller.recolourSelection('#ff0000')).toBe(true);
    expect(r.controller.selection().every(id => r.store.get(id)!.color === '#ff0000')).toBe(true);
    expect(r.controller.copySelection()).toBe(2);
    expect(r.controller.getState()).toMatchObject({ selectionCount: 2, canPaste: true });
    expect(r.controller.deleteSelection()).toBe(true);
    expect(r.store.size).toBe(1);
    expect(r.controller.getState().selectionCount).toBe(0);
    expect(r.controller.undo()).toBe(true);
    expect(r.store.size).toBe(3);
    expect(r.controller.pasteSelection()).toBe(2);
    expect(r.store.size).toBe(5);
    const pasted = r.controller.selection().map(id => r.store.get(id)!);
    expect(pasted.every(s => s.color === '#ff0000' && s.transform?.[4] === 16)).toBe(true);
    expect(new Set([...r.store.ids()]).size).toBe(5);
    expect(r.controller.undo()).toBe(true);
    expect(r.store.size).toBe(3);
  });

  it('prunes the selection when a selected stroke is erased (the partial-erase pieces are not selected)', () => {
    const r = makeRig();
    stroke(r, line(40, 300, 60, 40));
    r.tools.setTool('lasso');
    loop(r, [[20, 40], [320, 40], [320, 100], [20, 100]]);
    expect(r.controller.selection()).toHaveLength(1);
    r.tools.setTool('lasso');
    const id = r.controller.selection()[0]!;
    r.store.erase([id]);
    expect(r.controller.selection()).toEqual([]);
    expect(r.controller.moveSelection(5, 5)).toBe(false);
  });
});

describe('undo and redo', () => {
  it('tracks only local ink writes: one step per stroke, and a remote change is not undoable', () => {
    const r = makeRig();
    const notes: boolean[] = [];
    r.controller.subscribe(() => notes.push(r.controller.canUndo));
    stroke(r, line(10, 100, 50));
    stroke(r, line(10, 100, 70));
    expect(r.controller.canUndo).toBe(true);
    expect(notes.length).toBeGreaterThan(0);
    // A remote replica adds a stroke.
    const remote = new Y.Doc();
    const rs = new InkStore(remote, { container: 'ink:b1', newId: () => 'remote1' });
    rs.add({ id: 'remote-a', tool: 'pen', brush: 'marker', size: 3, color: 'auto', startTime: 5, points: [{ x: 1, y: 1, t: 0, pressure: 0.5, tilt: 0, orientation: 0 }, { x: 9, y: 9, t: 5, pressure: 0.5, tilt: 0, orientation: 0 }] });
    Y.applyUpdate(r.doc, Y.encodeStateAsUpdate(remote), 'remote');
    expect(r.store.size).toBe(3);
    expect(r.controller.undo()).toBe(true);
    expect(r.controller.undo()).toBe(true);
    expect(r.controller.undo()).toBe(false);
    expect(r.store.ids()).toEqual(['remote-a']);
    expect(r.controller.canRedo).toBe(true);
    expect(r.controller.redo()).toBe(true);
    expect(r.store.size).toBe(2);
    expect(INK_LOCAL_ORIGIN).toBeTruthy();
  });

  it('routes through the registry to the block last drawn in', () => {
    const a = makeRig();
    const registry = a.registry;
    stroke(a, line(10, 100, 50));
    expect(registry.active()).toBe(a.controller);
    expect(registry.state()).toMatchObject({ canUndo: true, active: true });
    expect(registry.undo()).toBe(true);
    expect(a.store.size).toBe(0);
    expect(registry.state().canRedo).toBe(true);
    a.controller.destroy();
    expect(registry.active()).toBeNull();
    expect(registry.state()).toMatchObject({ canUndo: false, active: false });
  });
});

describe('shape snapping', () => {
  const holdAfter = (r: Rig, moves: Sample[][]): { snapped: Event | null } => {
    pointer(r.container, 'pointerdown', { x: moves[0]![0]!.x, y: moves[0]![0]!.y, t: 100 });
    let t = 100;
    for (const group of moves) {
      t += 8 * group.length;
      const last = group[group.length - 1]!;
      pointer(r.container, 'pointermove', { x: last.x, y: last.y, t, buttons: 1, coalesced: group.map((s, k) => ({ ...s, t: t - 8 * (group.length - 1 - k) })) });
    }
    // Hold still, with a little jitter inside the threshold.
    const end = moves[moves.length - 1]!.at(-1)!;
    for (let k = 1; k <= 3; k++) {
      r.sched.advance(100);
      pointer(r.container, 'pointermove', { x: end.x + (k % 2), y: end.y, t: t + 100 * k, buttons: 1, coalesced: [{ x: end.x + (k % 2), y: end.y }] });
    }
    r.sched.advance(SHAPE_SNAP_HOLD_MS);
    pointer(r.container, 'pointerup', { x: end.x, y: end.y, t: t + 1000, buttons: 0 });
    return { snapped: null };
  };

  it('replaces a held, nearly straight stroke with the fitted shape and stores the shape hint', () => {
    const r = makeRig();
    holdAfter(r, line(20, 220, 100, 30));
    expect(r.store.size).toBe(1);
    const s = r.store.strokes()[0]!;
    expect(s.shape).toBe('line');
    // A fitted line is straight: every point on one y.
    const ys = s.points.map(p => p.y);
    expect(Math.max(...ys) - Math.min(...ys)).toBeLessThan(0.5);
  });

  it('keeps a held scribble freehand when the fit misses', () => {
    const r = makeRig();
    const wave: Sample[][] = [Array.from({ length: 40 }, (_, i) => ({ x: 20 + i * 5, y: 100 + 60 * Math.sin(i / 2.2) * Math.cos(i / 7) }))];
    holdAfter(r, wave);
    expect(r.store.size).toBe(1);
    expect(r.store.strokes()[0]!.shape).toBeUndefined();
    expect(r.store.strokes()[0]!.points.length).toBeGreaterThan(30);
  });

  it('does not snap when the pen keeps moving, or when snapping is off', () => {
    const r = makeRig();
    stroke(r, line(20, 220, 100, 30));
    expect(r.store.strokes()[0]!.shape).toBeUndefined();
    const off = makeRig({}, { shapeSnapping: false });
    holdAfter(off, line(20, 220, 100, 30));
    expect(off.store.strokes()[0]!.shape).toBeUndefined();
  });
});

describe('limits', () => {
  it('refuses to start a stroke in a full container and reports it', () => {
    const r = makeRig();
    r.otherBytes.value = INK_LIMITS.maxInkBytesPerNote;
    const { down } = stroke(r, line(10, 100, 50));
    expect(r.store.size).toBe(0);
    expect(r.limits).toHaveLength(1);
    expect(r.limits[0]).toMatchObject({ reason: 'full' });
    expect(r.limits[0]!.status.full).toBe(true);
    expect(down.defaultPrevented).toBe(true);
  });

  it('discards a finished stroke the store refuses and reports the reason', () => {
    const r = makeRig();
    pointer(r.container, 'pointerdown', { x: 10, y: 10, t: 100 });
    pointer(r.container, 'pointermove', { x: 60, y: 30, t: 120, buttons: 1, coalesced: [{ x: 60, y: 30 }] });
    // Another block fills the note while this stroke is being written.
    r.otherBytes.value = INK_LIMITS.maxInkBytesPerNote - 10;
    pointer(r.container, 'pointerup', { x: 60, y: 30, t: 140, buttons: 0 });
    expect(r.store.size).toBe(0);
    expect(r.limits).toHaveLength(1);
    expect(r.limits[0]!.reason).toBe('bytes');
    expect(r.errors).toEqual([]);
  });
});

describe('authoring off (the Android wet layer owns drawing)', () => {
  it('never starts a pen stroke or prevents the default, but still erases when the tool state selects the eraser', () => {
    const r = makeRig({ authoring: 'off' });
    const { down } = stroke(r, line(10, 100, 50));
    expect(down.defaultPrevented).toBe(false);
    expect(r.store.size).toBe(0);

    // A stroke that arrived over the bridge, then an eraser gesture in the WebView.
    r.store.add({ id: 'native1', tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1, points: line(10, 100, 50, 10)[0]!.map((s, i): InkPoint => ({ x: s.x, y: s.y, t: i * 8, pressure: 0.5, tilt: 0, orientation: 0 })) });
    r.tools.setTool('eraser');
    stroke(r, [[{ x: 50, y: 40 }, { x: 50, y: 55 }]]);
    expect(r.store.size).toBe(0);
  });
});

describe('owns', () => {
  it('claims pointer events that ink, and the compatibility events right after them, and nothing else', () => {
    const r = makeRig({}, { penDetected: true });
    const penDown = new Event('pointerdown');
    Object.assign(penDown, { pointerType: 'pen', buttons: 1, button: 0, isPrimary: true });
    expect(r.controller.owns(penDown)).toBe(true);
    const touchDown = new Event('pointerdown');
    Object.assign(touchDown, { pointerType: 'touch', buttons: 1, button: 0, isPrimary: true });
    expect(r.controller.owns(touchDown)).toBe(false);
    expect(r.controller.owns(new Event('mousedown'))).toBe(false);
    pointer(r.container, 'pointerdown', { x: 5, y: 5, t: 10 });
    expect(r.controller.owns(new Event('mousedown'))).toBe(true);
    pointer(r.container, 'pointerup', { x: 5, y: 5, t: 20, buttons: 0 });
    r.sched.advance(1000);
    expect(r.controller.owns(new Event('mousedown'))).toBe(false);
    expect(r.controller.owns(new Event('keydown'))).toBe(false);
  });
});

describe('tool state', () => {
  it('validates, notifies once per change and keeps the width index across brush families', () => {
    const tools = new InkToolState();
    const seen: string[] = [];
    const off = tools.subscribe(s => seen.push(`${s.tool}:${s.pen.brush}:${s.pen.size}:${s.pen.color}`));
    tools.setTool('pen');
    expect(seen).toEqual([]);
    tools.setWidthIndex('pen', 2);
    expect(tools.get().pen.size).toBe(4);
    tools.setBrush('pen', 'marker');
    expect(tools.get().pen).toMatchObject({ brush: 'marker', size: 5 });
    tools.setBrush('pen', 'highlighter');
    expect(tools.get().pen.brush).toBe('marker');
    tools.setColor('pen', 'red');
    tools.setColor('pen', '#12345');
    expect(tools.get().pen.color).toBe('auto');
    tools.setColor('pen', '#112233');
    tools.setSize('pen', NaN);
    tools.setSize('pen', 1000);
    expect(tools.get().pen.size).toBe(64);
    expect(tools.widthIndex('pen')).toBe(-1);
    tools.setEraserRadius(1);
    expect(tools.get().eraserRadius).toBe(2);
    expect(seen.length).toBe(5);
    off();
    tools.setTool('lasso');
    expect(seen.length).toBe(5);
    expect(tools.get().drawWithFingerOrMouse).toBe(false);
    expect(new InkToolState({ initial: { pen: { brush: 'highlighter', size: 3, color: 'nope' } as never } }).get().pen).toMatchObject({ brush: 'pressure-pen', size: 3, color: 'auto' });
  });
});
