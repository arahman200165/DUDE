import { isCaptureKey } from './format';

/**
 * The SaveSphere capture link (32-SS3, Milestone 902, PD-186): `dude-devtools://savesphere/capture`, optionally `?mode=note|link|photo` (the widget and the tile, Milestone 903) or `?shared=<UUIDv7>`
 * (a queued capture to show). It is navigation only: the query carries a fixed mode word or an opaque queue key, never content, and anything else opens the bare route. The native side
 * (`LaunchRequests.kt`) refuses to store any other shape, and this parser is the second check before the router sees a link. Pure.
 */
export const CAPTURE_ROUTE = '/savesphere/capture';
export const CAPTURE_MODES = ['note', 'link', 'photo'] as const;
export type CaptureMode = (typeof CAPTURE_MODES)[number];

export interface CaptureLink {
  readonly mode?: CaptureMode;
  readonly shared?: string;
}

const LINK = /^(?:dude-devtools:\/\/savesphere|\/savesphere)\/capture(?:\?([^#]*))?$/;
const isMode = (value: string | null): value is CaptureMode => value !== null && (CAPTURE_MODES as readonly string[]).includes(value);

/** The validated link, `{}` for the bare route (including a capture link whose parameters are not valid), or null when [raw] is not a capture link at all. `shared` wins over `mode`. */
export function parseCaptureLink(raw: string): CaptureLink | null {
  const match = LINK.exec(raw);
  if (match === null) return null;
  const params = new URLSearchParams(match[1] ?? '');
  const shared = params.get('shared');
  if (shared !== null && isCaptureKey(shared)) return { shared };
  const mode = params.get('mode');
  if (isMode(mode)) return { mode };
  return {};
}

/** The router path of a link: `/savesphere/capture`, with `?shared=<key>` or `?mode=<word>` when there is one. */
export function captureLinkPath(link: CaptureLink): string {
  if (link.shared !== undefined && isCaptureKey(link.shared)) return `${CAPTURE_ROUTE}?shared=${link.shared}`;
  if (link.mode !== undefined && isMode(link.mode)) return `${CAPTURE_ROUTE}?mode=${link.mode}`;
  return CAPTURE_ROUTE;
}
