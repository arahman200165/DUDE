import type { PlatformBridge } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { INK_RECOGNIZE_LIMITS, type InkRecognizeResult, type InkRecognizeStroke } from '@dude-devtools/contracts/system/system-types';
import { sanitizeRecognizedInk, type DecodedStrokeSet, type InkRecognizer, type InkRecognizerAvailability, type RecognizedInk, type RecognizedLine } from '@dude-devtools/savesphere';

/** The engine id written into the record's `engine` field (PD-224). */
export const WINDOWS_INK_ENGINE_ID = 'windows-ink-recognizer';
/** Bump when the helper's reading changes in a way that should make a record stale. */
export const WINDOWS_INK_ENGINE_VERSION = 'inkrecognizercontainer-1';

/** How long a probe answer is trusted: a ready engine is asked again after 5 minutes, a missing one after 30 seconds (a language pack may just have been installed). */
const READY_TTL_MS = 5 * 60_000;
const UNAVAILABLE_TTL_MS = 30_000;

type SysBridge = PlatformBridge['sys'];

function abortError(): Error {
  return new DOMException('Handwriting recognition was aborted.', 'AbortError');
}

/** Keep at most `max` of `count` indexes, evenly spread, always including the first and the last. */
function thinnedIndexes(count: number, max: number): number[] {
  if (count <= max) return Array.from({ length: count }, (_, i) => i);
  const keep = Math.max(2, max);
  const out: number[] = [];
  for (let i = 0; i < keep; i++) out.push(Math.round((i * (count - 1)) / (keep - 1)));
  return out;
}

interface Request {
  strokes: InkRecognizeStroke[];
  /** The input stroke id of each request stroke, by request index. */
  ids: string[];
}

/**
 * Turn the editor's decoded stroke set into the validated `recognizeInk` request: non-finite samples are dropped, values are clamped into the bounds main enforces, the strokes' absolute
 * start times are rebased to the earliest one (small numbers), and a set past the point limits is thinned evenly (the recognizer needs shape, not every sample).
 */
export function toRecognizeInkRequest(set: DecodedStrokeSet): Request {
  const c = INK_RECOGNIZE_LIMITS.maxCoordinate;
  const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));
  const usable = set.strokes.slice(0, INK_RECOGNIZE_LIMITS.maxStrokes);
  let origin = Number.POSITIVE_INFINITY;
  for (const stroke of usable) if (Number.isFinite(stroke.startTime)) origin = Math.min(origin, stroke.startTime);
  if (!Number.isFinite(origin)) origin = 0;

  const cleaned: { id: string; start: number; x: number[]; y: number[]; t: number[]; pressure: number[] }[] = [];
  let total = 0;
  for (const stroke of usable) {
    const n = Math.min(stroke.x.length, stroke.y.length, stroke.t.length, stroke.pressure.length);
    const x: number[] = [], y: number[] = [], t: number[] = [], pressure: number[] = [];
    for (let i = 0; i < n; i++) {
      const px = stroke.x[i] as number, py = stroke.y[i] as number, pt = stroke.t[i] as number, pp = stroke.pressure[i] as number;
      if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pt)) continue;
      x.push(clamp(px, -c, c)); y.push(clamp(py, -c, c));
      t.push(Math.round(clamp(pt, 0, INK_RECOGNIZE_LIMITS.maxTimeMs)));
      pressure.push(Number.isFinite(pp) ? clamp(pp, 0, 1) : 0.5);
    }
    if (x.length === 0) continue;
    const start = Number.isFinite(stroke.startTime) ? clamp(Math.round(stroke.startTime - origin), 0, INK_RECOGNIZE_LIMITS.maxStartMs) : 0;
    const keep = thinnedIndexes(x.length, INK_RECOGNIZE_LIMITS.maxPointsPerStroke);
    cleaned.push({ id: stroke.id, start, x: keep.map((i) => x[i] as number), y: keep.map((i) => y[i] as number), t: keep.map((i) => t[i] as number), pressure: keep.map((i) => pressure[i] as number) });
    total += keep.length;
  }
  if (total > INK_RECOGNIZE_LIMITS.maxTotalPoints) {
    const budget = Math.max(2, Math.floor(INK_RECOGNIZE_LIMITS.maxTotalPoints / cleaned.length));
    for (const stroke of cleaned) {
      const keep = thinnedIndexes(stroke.x.length, budget);
      stroke.x = keep.map((i) => stroke.x[i] as number); stroke.y = keep.map((i) => stroke.y[i] as number);
      stroke.t = keep.map((i) => stroke.t[i] as number); stroke.pressure = keep.map((i) => stroke.pressure[i] as number);
    }
  }
  return {
    strokes: cleaned.map(({ start, x, y, t, pressure }) => ({ start, x, y, t, pressure })),
    ids: cleaned.map((stroke) => stroke.id),
  };
}

function isResult(value: unknown): value is InkRecognizeResult {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record['available'] === 'boolean' && Array.isArray(record['lines']);
}

/**
 * The Windows desktop handwriting engine (Milestone 973 part B, PD-224): the renderer side of the `windows-sys` helper's `recognizeInk` read method (`InkRecognizerContainer`, run in a
 * short-lived worker process by the helper). It is provided only where `window.dude.sys` exists, so Hub web and the PWA keep a null recognizer. The renderer sends strokes, never a path.
 *
 * `available()` is `ready` only when the helper answers the empty-stroke probe with a registered English recognizer; any failure (no bridge, helper missing or crashed, no language pack) is
 * `unavailable`. The answer is cached briefly so the scheduler's per-run check does not spawn a worker each time. The engine reports no confidence, so none is written.
 */
export class WindowsInkRecognizer implements InkRecognizer {
  readonly id = WINDOWS_INK_ENGINE_ID;
  readonly version = WINDOWS_INK_ENGINE_VERSION;
  readonly language = 'en';
  readonly source = 'device' as const;

  private cached: { availability: InkRecognizerAvailability; until: number } | null = null;

  constructor(private readonly sys: () => SysBridge | undefined, private readonly now: () => number = () => Date.now()) {}

  async available(): Promise<InkRecognizerAvailability> {
    const at = this.now();
    if (this.cached && at < this.cached.until) return this.cached.availability;
    const availability = await this.probe();
    this.cached = { availability, until: at + (availability === 'ready' ? READY_TTL_MS : UNAVAILABLE_TTL_MS) };
    return availability;
  }

  private async probe(): Promise<InkRecognizerAvailability> {
    const sys = this.sys();
    if (!sys) return 'unavailable';
    try {
      const reply = await sys.call('recognizeInk', { strokes: [] });
      return reply.ok && isResult(reply.data) && reply.data.available ? 'ready' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  async recognize(set: DecodedStrokeSet, signal: AbortSignal): Promise<RecognizedInk> {
    if (signal.aborted) throw abortError();
    const sys = this.sys();
    if (!sys) throw new Error('The Windows ink recognizer is not available here.');
    const request = toRecognizeInkRequest(set);
    if (request.strokes.length === 0) return { lines: [] };

    const reply = await sys.call('recognizeInk', { strokes: request.strokes });
    if (signal.aborted) throw abortError();
    if (!reply.ok) {
      this.cached = null;
      throw new Error(reply.error || 'The Windows ink recognizer failed.');
    }
    const data: unknown = reply.data;
    if (!isResult(data)) throw new Error('The Windows ink recognizer returned an unreadable answer.');
    if (!data.available) {
      this.cached = null;
      throw new Error(data.reason === 'handwriting-language-missing' ? 'No English handwriting recognizer is installed.' : 'The Windows ink recognizer is unavailable.');
    }
    const lines: RecognizedLine[] = [];
    for (const line of data.lines) {
      if (typeof line !== 'object' || line === null || typeof line.text !== 'string') continue;
      const indexes: unknown[] = Array.isArray(line.strokeIndexes) ? line.strokeIndexes : [];
      const strokeIds: string[] = [];
      for (const index of indexes) {
        const id = typeof index === 'number' && Number.isInteger(index) ? request.ids[index] : undefined;
        if (id !== undefined) strokeIds.push(id);
      }
      lines.push({ text: line.text, strokeIds });
    }
    return sanitizeRecognizedInk({ lines }, new Set(request.ids));
  }
}
