/** Turning pointer events into ink points. DOM-typed but pure: it reads the fields of an event-like object and nothing else. */
import type { InkPoint } from '@dude-devtools/savesphere-ink';

/** The fields of a `PointerEvent` used for a point. */
export interface PointerSample {
  readonly clientX: number;
  readonly clientY: number;
  readonly pressure: number;
  readonly tiltX?: number;
  readonly tiltY?: number;
  readonly timeStamp: number;
}

/** The ink container's frame in the viewport and its CSS scale (CSS transforms on an ancestor), to map client coordinates to container units. */
export interface ContainerFrame {
  readonly left: number;
  readonly top: number;
  readonly scaleX: number;
  readonly scaleY: number;
  /**
   * An exact map from client coordinates to container units, for a container laid out under a rotation (a PDF page shown rotated, Milestone 978). When present it replaces the
   * left/top/scale arithmetic; it may answer null for a degenerate transform, and the arithmetic is used then.
   */
  readonly map?: (clientX: number, clientY: number) => readonly [number, number] | null;
}

const DEG = Math.PI / 180;

/**
 * Pen tilt from `tiltX` and `tiltY` (degrees, -90 to 90): the angle from the surface normal (0 perpendicular, PI/2 flat) and the
 * azimuth of the lean in 0 to 2 PI. A pen with no tilt reports (0, 0). Twist is not used.
 */
export function tiltAndOrientation(tiltX: number | undefined, tiltY: number | undefined): { tilt: number; orientation: number } {
  const x = Math.tan(Math.max(-89.9, Math.min(89.9, tiltX ?? 0)) * DEG);
  const y = Math.tan(Math.max(-89.9, Math.min(89.9, tiltY ?? 0)) * DEG);
  const tilt = Math.min(Math.PI / 2, Math.atan(Math.hypot(x, y)));
  let orientation = Math.atan2(y, x);
  if (orientation < 0) orientation += 2 * Math.PI;
  return { tilt, orientation: tilt === 0 ? 0 : orientation };
}

/** Normalised pressure: a device that reports none (0, which a mouse or touch can) draws at the mid value. */
export const normalisePressure = (pressure: number): number => (Number.isFinite(pressure) && pressure > 0 ? Math.min(1, pressure) : 0.5);

/** One sample as an ink point; `t` is the integer milliseconds since the stroke's first sample and never goes backwards (`minT` is the previous point's). */
export function inkPointFromSample(s: PointerSample, frame: ContainerFrame, t0: number, minT = 0): InkPoint {
  const { tilt, orientation } = tiltAndOrientation(s.tiltX, s.tiltY);
  const mapped = frame.map?.(s.clientX, s.clientY) ?? null;
  return {
    x: mapped !== null ? mapped[0] : (s.clientX - frame.left) * frame.scaleX,
    y: mapped !== null ? mapped[1] : (s.clientY - frame.top) * frame.scaleY,
    t: Math.max(minT, Math.round(s.timeStamp - t0)),
    pressure: normalisePressure(s.pressure),
    tilt,
    orientation,
  };
}

/** The events Chromium folded into one move (every move, always: it coalesces only when the main thread is behind the input), or the event itself. */
export function coalescedSamples<E extends PointerSample>(e: E & { getCoalescedEvents?: () => PointerSample[] }): readonly PointerSample[] {
  const list = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
  return list.length > 0 ? list : [e];
}

/** The predicted tail of the stroke (about 5 events per move on Chromium), for the wet stroke only; never stored. */
export function predictedSamples(e: { getPredictedEvents?: () => PointerSample[] }): readonly PointerSample[] {
  return typeof e.getPredictedEvents === 'function' ? e.getPredictedEvents() : [];
}
