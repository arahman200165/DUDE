import type { SaveSphereDocServerControl } from '@dude-devtools/contracts/hub';
import type { SaveStatus } from '@dude-devtools/savesphere/save-state';

/** Why a link will not come back by itself: the page (or the owner) has to act. */
export type SaveSphereDocTerminalReason = 'unavailable' | 'session-expired' | 'transferred' | 'incompatible';

/** A lost link: `retry` means the adapter reconnects on its own, `terminal` means it stopped for good. */
export type SaveSphereDocLinkDown = { readonly kind: 'retry' } | { readonly kind: 'terminal'; readonly reason: SaveSphereDocTerminalReason };

/** What an adapter reports to the document session. Everything arrives in wire order. */
export interface SaveSphereDocLinkEvents {
  /** The link is ready (every successful (re)connect, after hello and welcome): the session opens its channel now. */
  welcome(): void;
  /** An `opened`, `ack`, `doc-error` or `error` control frame from the Hub. */
  control(message: Exclude<SaveSphereDocServerControl, { type: 'welcome' }>): void;
  /** One binary frame `[channel][kind][payload]`, exactly as the Hub sent it. */
  frame(data: Uint8Array): void;
  /**
   * Only a transport that knows the durable state itself reports this (the desktop replica: `locally saved`, `pending upload`, `saved to Hub`, `failed`, from the
   * Agent). Once it has, the session shows exactly that instead of deriving a state from acks, which on the desktop mean "written locally", not "at the Hub".
   */
  saveState?(status: SaveStatus): void;
  /** The link went down. Frames sent after this and before the next `welcome` are dropped by the adapter. */
  down(down: SaveSphereDocLinkDown): void;
}

/** `doc` is the `doc_id` of a document other than the item's note body (a `pdf-annotations` layer, Milestone 978); without it the channel is the note body. */
export type SaveSphereDocLinkControl = { readonly type: 'open'; readonly channel: number; readonly item: string; readonly doc?: string } | { readonly type: 'close'; readonly channel: number };

export interface SaveSphereDocLink {
  sendControl(message: SaveSphereDocLinkControl): void;
  sendFrame(frame: Uint8Array): void;
  /** Skips the wait before the next reconnect attempt (the owner pressed Retry). A no-op while connected. */
  reconnectNow(): void;
  /** Closes the link without a `down` event; the adapter stops reconnecting. */
  stop(): void;
}

/**
 * The environment's way to reach the Hub document socket (`WS /api/v1/savesphere/doc`). Hub web: a same-origin socket authenticated by the owner
 * cookie. Everything else has none. The adapter owns hello, heartbeat, backoff and close codes; `SaveSphereDocSession` owns the Y.Doc, the y-protocols
 * exchange and the save state, so it is testable with a fake link and real Yjs.
 */
export interface SaveSphereDocTransport {
  start(events: SaveSphereDocLinkEvents): SaveSphereDocLink;
}

/** Pages, standalone web and a desktop for now: the session reports `unavailable` at once and never connects. */
export const UNAVAILABLE_SAVESPHERE_DOC_TRANSPORT: SaveSphereDocTransport = {
  start: (events) => {
    events.down({ kind: 'terminal', reason: 'unavailable' });
    return { sendControl: () => undefined, sendFrame: () => undefined, reconnectNow: () => undefined, stop: () => undefined };
  },
};
