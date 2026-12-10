import { isMirrorItemId } from '@dude-devtools/contracts';
import type { DesktopMirrorIncomingResult, DesktopMirrorPushPayload } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { parseIncomingResult, parsePushPayload } from '../savesphere-mirror/mirror-validation';

/**
 * Strict parsers for the arguments of the external-editor channels (32-SS3, Milestone 921, PD-196). They reuse the mirror's: a session opens from the same payload the mirror pushes (an item id and its
 * content; nothing in it names a path) and a save is answered with the same result the mirror's incoming events get. A parser returns the cleaned value or null; an unknown key is a refusal.
 */
const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

export const parseOpenPayload = (value: unknown): DesktopMirrorPushPayload | null => parsePushPayload(value);

export function parseStopParams(value: unknown): { itemId: string; discard: boolean } | null {
  if (!isPlain(value)) return null;
  for (const key of Object.keys(value)) if (key !== 'itemId' && key !== 'discard') return null;
  if (!isMirrorItemId(value['itemId'])) return null;
  if (value['discard'] !== undefined && typeof value['discard'] !== 'boolean') return null;
  return { itemId: value['itemId'], discard: value['discard'] === true };
}

export const parseSaveResult = (value: unknown): DesktopMirrorIncomingResult | null => parseIncomingResult(value);
