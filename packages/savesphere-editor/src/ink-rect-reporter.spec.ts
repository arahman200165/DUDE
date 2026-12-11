// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InkRectReporter, type InkRectMessage, type RectFrameScheduler } from './ink-rect-reporter.js';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

let root: HTMLElement;
let reports: InkRectMessage[];
let queue: Array<() => void>;
let active: boolean;
let preferred: string | null;
const boxes = new Map<string, Box>();

const frames: RectFrameScheduler = {
  request: cb => queue.push(cb),
  cancel: () => {
    queue = [];
  },
};
const runFrame = (): void => {
  const pending = queue;
  queue = [];
  for (const cb of pending) cb();
};

function addBlock(id: string, box: Box): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('data-ink-block', '');
  el.setAttribute('data-block-id', id);
  Object.defineProperty(el, 'clientWidth', { value: box.width, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: box.height, configurable: true });
  el.getBoundingClientRect = () => {
    const b = boxes.get(id)!;
    return { left: b.left, top: b.top, width: b.width, height: b.height, right: b.left + b.width, bottom: b.top + b.height, x: b.left, y: b.top, toJSON: () => ({}) } as DOMRect;
  };
  boxes.set(id, box);
  root.appendChild(el);
  return el;
}

function makeReporter(): InkRectReporter {
  return new InkRectReporter({ root, report: m => reports.push(m), isActive: () => active, preferredBlockId: () => preferred, frames });
}

beforeEach(() => {
  document.body.innerHTML = '';
  root = document.createElement('div');
  document.body.appendChild(root);
  reports = [];
  queue = [];
  active = true;
  preferred = null;
  boxes.clear();
  Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
  Object.defineProperty(window, 'devicePixelRatio', { value: 2.625, configurable: true });
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('InkRectReporter', () => {
  it('reports the visible block once, throttled to a frame, with the device pixel ratio as the scale', () => {
    addBlock('a', { left: 16, top: 120.126, width: 368, height: 240 });
    const reporter = makeReporter();
    reporter.invalidate();
    reporter.invalidate();
    expect(reports).toEqual([]);
    expect(queue).toHaveLength(1);
    runFrame();
    expect(reports).toEqual([{ type: 'ink-rect', blockId: 'a', visible: true, x: 16, y: 120.13, width: 368, height: 240, scale: 2.625 }]);
    // Nothing moved: no second report.
    reporter.invalidate();
    runFrame();
    expect(reports).toHaveLength(1);
    reporter.destroy();
  });

  it('reports again on scroll, resize and layout change, and only when the value changed', () => {
    addBlock('a', { left: 16, top: 100, width: 368, height: 240 });
    const reporter = makeReporter();
    reporter.flushNow();
    boxes.get('a')!.top = 40;
    document.dispatchEvent(new Event('scroll'));
    runFrame();
    expect(reports.map(r => r.y)).toEqual([100, 40]);
    boxes.get('a')!.top = 41;
    window.dispatchEvent(new Event('resize'));
    runFrame();
    expect(reports.map(r => r.y)).toEqual([100, 40, 41]);
    // A text edit above the block (a layout change the observers see) is one more report.
    boxes.get('a')!.top = 60;
    root.appendChild(document.createElement('p'));
    return Promise.resolve().then(() => {
      runFrame();
      expect(reports.map(r => r.y)).toEqual([100, 40, 41, 60]);
      reporter.destroy();
    });
  });

  it('subtracts the visual viewport offset and folds the pinch zoom into the scale', () => {
    addBlock('a', { left: 50, top: 300, width: 300, height: 200 });
    const listeners = new Map<string, EventListener>();
    const vv = { width: 200, height: 300, offsetLeft: 10, offsetTop: 100, scale: 2, addEventListener: (t: string, l: EventListener) => listeners.set(t, l), removeEventListener: () => undefined };
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    try {
      const reporter = makeReporter();
      reporter.flushNow();
      expect(reports).toEqual([{ type: 'ink-rect', blockId: 'a', visible: true, x: 40, y: 200, width: 300, height: 200, scale: 5.25 }]);
      vv.offsetTop = 150;
      listeners.get('scroll')!(new Event('scroll'));
      runFrame();
      expect(reports.at(-1)).toMatchObject({ y: 150, scale: 5.25 });
      reporter.destroy();
    } finally {
      Object.defineProperty(window, 'visualViewport', { value: undefined, configurable: true });
    }
  });

  it('prefers a pen-hovered block, then the preferred block, then the one with the most visible area', () => {
    addBlock('a', { left: 0, top: 500, width: 400, height: 240 });
    addBlock('b', { left: 0, top: 100, width: 400, height: 240 });
    addBlock('c', { left: 0, top: -200, width: 400, height: 240 });
    const reporter = makeReporter();
    reporter.flushNow();
    expect(reports.at(-1)).toMatchObject({ blockId: 'b', visible: true });
    preferred = 'a';
    reporter.flushNow();
    expect(reports.at(-1)).toMatchObject({ blockId: 'a' });
    const over = new Event('pointerover', { bubbles: true });
    Object.defineProperty(over, 'pointerType', { value: 'pen' });
    root.querySelector('[data-block-id="b"]')!.dispatchEvent(over);
    runFrame();
    expect(reports.at(-1)).toMatchObject({ blockId: 'b' });
    // A finger hover never counts, and a hovered block that scrolled out of view is not chosen.
    const touch = new Event('pointerover', { bubbles: true });
    Object.defineProperty(touch, 'pointerType', { value: 'touch' });
    root.querySelector('[data-block-id="a"]')!.dispatchEvent(touch);
    expect(queue).toHaveLength(0);
    boxes.get('b')!.top = -900;
    reporter.flushNow();
    expect(reports.at(-1)).toMatchObject({ blockId: 'a' });
    reporter.destroy();
  });

  it('hides the rect once when ink is off or no block is visible, and sends nothing before the first visible rect', () => {
    addBlock('a', { left: 0, top: 100, width: 400, height: 240 });
    active = false;
    const reporter = makeReporter();
    reporter.flushNow();
    expect(reports).toEqual([]);
    active = true;
    reporter.flushNow();
    expect(reports).toHaveLength(1);
    active = false;
    reporter.flushNow();
    reporter.flushNow();
    expect(reports).toHaveLength(2);
    expect(reports[1]).toEqual({ type: 'ink-rect', blockId: 'a', visible: false, x: 0, y: 0, width: 0, height: 0, scale: 2.625 });
    // Back on with the same rect: it is sent again, because native dropped it.
    active = true;
    reporter.flushNow();
    expect(reports).toHaveLength(3);
    expect(reports[2]).toMatchObject({ blockId: 'a', visible: true });
    // Scrolled out of view.
    boxes.get('a')!.top = 5000;
    reporter.flushNow();
    expect(reports[3]).toMatchObject({ blockId: 'a', visible: false });
    reporter.destroy();
  });

  it('stops after destroy and after reset forgets what was sent', () => {
    addBlock('a', { left: 0, top: 100, width: 400, height: 240 });
    const reporter = makeReporter();
    reporter.flushNow();
    reporter.reset();
    expect(reporter.currentBlockId()).toBeNull();
    reporter.flushNow();
    expect(reports).toHaveLength(2);
    reporter.destroy();
    document.dispatchEvent(new Event('scroll'));
    reporter.invalidate();
    expect(queue).toHaveLength(0);
  });

  it('reports an image overlay by its rendered rect (it is laid out at the natural size and scaled), and skips one that is still hidden', () => {
    const overlay = document.createElement('div');
    overlay.setAttribute('data-image-ink', '');
    overlay.setAttribute('data-block-id', 'img');
    Object.defineProperty(overlay, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(overlay, 'clientHeight', { value: 600, configurable: true });
    overlay.getBoundingClientRect = () => ({ left: 20, top: 80, width: 200, height: 150, right: 220, bottom: 230, x: 20, y: 80, toJSON: () => ({}) }) as DOMRect;
    overlay.hidden = true;
    root.appendChild(overlay);
    const reporter = makeReporter();
    reporter.flushNow();
    expect(reports).toEqual([]);
    overlay.hidden = false;
    reporter.flushNow();
    expect(reports).toEqual([{ type: 'ink-rect', blockId: 'img', visible: true, x: 20, y: 80, width: 200, height: 150, scale: 2.625 }]);
  });
});
