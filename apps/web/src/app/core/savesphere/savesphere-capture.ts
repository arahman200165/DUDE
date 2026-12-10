import type { SaveSphereCaptureEnvelope, SaveSphereCaptureResponse } from '@dude-devtools/contracts/hub';
import { SAVE_STATE_LABELS } from '@dude-devtools/savesphere/save-state';
import { safeExternalUrl } from './savesphere-bookmark';

/**
 * The web capture model (32-SS3, Milestone 899 part B; PD-184, PD-188, PD-189), pure: the draft a surface (the capture box, the capture page, a drop) builds, the `CaptureSubmitter` interface the
 * Milestone 900 queue slots in behind, the envelope, the idempotency key, query-prefill parsing (untrusted text), the key rules of the box and the sentences in the PD-164 vocabulary.
 * Every sentence is fixed text: nothing the Hub or a page said is put in a live region.
 */

/** The channels a Hub-web surface may claim (a subset of the closed set of `SAVESPHERE_CAPTURE_CHANNELS`): `share-pwa` is the Milestone 900 share target. */
export type WebCaptureChannel = 'quick' | 'drop' | 'bookmarklet' | 'share-pwa';

/** Mirrors `SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH`, `SAVESPHERE_CAPTURE_FILES_MAX`, the title and remark limits of the envelope schema (a spec compares them with the contract). */
export const CAPTURE_LIMITS = { text: 256 * 1024, files: 50, title: 300, remark: 4000, url: 8192 } as const;

/** What a surface hands over: everything the envelope carries except the files, which are uploaded first. The key is fixed when the draft is made and kept across retries. */
export interface CaptureDraft {
  readonly idempotencyKey: string;
  readonly channel: WebCaptureChannel;
  /** ISO instant the capture was made here. */
  readonly clientAt: string;
  readonly title?: string;
  readonly text?: string;
  readonly url?: string;
  readonly remark?: string;
}

export type CaptureReceipt = SaveSphereCaptureResponse;

/**
 * What the Milestone 900 queue answers instead of a receipt: the capture is durable in this browser's encrypted queue (`locally saved`), nothing has been sent yet, and the queue's runner will
 * upload it (the same idempotency key on every attempt). It carries no item id: the item exists only when the Hub answers.
 */
export interface CaptureQueued {
  readonly queued: true;
  readonly key: string;
  readonly state: 'locally-saved';
}

/** A direct submitter answers a receipt (the Hub answered); the queue answers `CaptureQueued`. Both are a success for the surface. */
export type CaptureSubmitResult = CaptureReceipt | CaptureQueued;

export const isCaptureQueued = (result: CaptureSubmitResult): result is CaptureQueued => 'queued' in result;

export interface CaptureUploadProgress {
  readonly fileIndex: number;
  readonly fileCount: number;
  readonly receivedBytes: number;
  readonly totalBytes: number;
}

export interface CaptureSubmitOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: CaptureUploadProgress) => void;
}

/**
 * The one way a web capture reaches the Hub. The default implementation (`PortCaptureSubmitter`) posts straight to the Hub and rejects with a `SaveSphereError` when offline; the Milestone 900
 * durable queue (`SaveSphereCaptureQueueService`, Hub web) provides the same interface through the `CAPTURE_SUBMITTER` token: it writes to the encrypted queue, acknowledges at once with
 * `CaptureQueued` (`locally saved`) and sends later. A retry is the same call with the same draft (so the same key) and the same files.
 */
export interface CaptureSubmitter {
  submit(draft: CaptureDraft, files: readonly File[], options?: CaptureSubmitOptions): Promise<CaptureSubmitResult>;
}

// ---- Idempotency key --------------------------------------------------------------------------------------------------------------------------------

const cryptoBytes = (length: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(length));

/** A UUIDv7 (RFC 9562): 48 bits of milliseconds, then random bits, with the version and variant set. It matches the envelope's key pattern (`^[A-Za-z0-9_-]{8,128}$`). */
export function newIdempotencyKey(now: number = Date.now(), random: (length: number) => Uint8Array = cryptoBytes): string {
  const bytes = Uint8Array.from(random(16));
  let stamp = Math.max(0, Math.floor(now));
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = stamp % 256;
    stamp = Math.floor(stamp / 256);
  }
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** What identifies a capture's content, so a retry of the same content keeps its key and a changed one gets a new one (a replayed key returns the FIRST receipt, so reusing it would drop an edit). */
export function captureSignature(parts: { readonly text?: string; readonly url?: string; readonly title?: string; readonly remark?: string }, files: readonly File[]): string {
  return JSON.stringify([parts.text ?? '', parts.url ?? '', parts.title ?? '', parts.remark ?? '', files.map((file) => [file.name, file.size, file.lastModified])]);
}

/** Keeps one idempotency key while the content is unchanged (a Retry), mints a new one when it changed, and forgets it once the capture is saved. */
export class CaptureKeyKeeper {
  private signature: string | null = null;
  private key: string | null = null;

  keyFor(signature: string, mint: () => string = () => newIdempotencyKey()): string {
    if (this.key === null || this.signature !== signature) {
      this.key = mint();
      this.signature = signature;
    }
    return this.key;
  }

  reset(): void {
    this.signature = null;
    this.key = null;
  }
}

// ---- Input ------------------------------------------------------------------------------------------------------------------------------------------

/** Removes NUL and other control characters (keeps newline and tab) and the bidirectional override controls, so pasted or prefilled text cannot reorder what is drawn. */
export function cleanCaptureText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F‪-‮⁦-⁩]/g, '');
}

export interface CaptureInput {
  readonly text?: string;
  readonly url?: string;
}

/** Text that is nothing but one http or https link (no whitespace, no userinfo) is a link and becomes a bookmark; anything else is text. Blank is neither. */
export function classifyCaptureInput(raw: string): CaptureInput {
  const text = cleanCaptureText(raw).trim();
  if (text === '') return {};
  if (!/\s/.test(text) && safeExternalUrl(text) !== null) return { url: text };
  return { text };
}

export interface CaptureFields {
  /** A link typed or prefilled into its own field. Blank is none. */
  readonly link?: string;
  readonly text?: string;
  readonly title?: string;
  readonly remark?: string;
}

const clip = (value: string, max: number): string => (value.length <= max ? value : value.slice(0, max));

export type DraftResult = { readonly ok: true; readonly draft: CaptureDraft } | { readonly ok: false; readonly message: string };

export const EMPTY_CAPTURE_MESSAGE = 'Type something, paste a link or add a file to capture.';

/**
 * Builds the draft for a set of fields and the number of files. A link field must be http or https; with no link field, a text that is one link becomes the link. Too long a text or remark is
 * refused (never cut, so nothing is silently lost); a title is only a label and is cut to the limit.
 */
export function buildCaptureDraft(fields: CaptureFields, fileCount: number, options: { readonly channel: WebCaptureChannel; readonly key: string; readonly now?: Date }): DraftResult {
  const linkText = cleanCaptureText(fields.link ?? '').trim();
  let url: string | undefined;
  let text: string | undefined;
  if (linkText !== '') {
    if (/\s/.test(linkText) || safeExternalUrl(linkText) === null) return { ok: false, message: 'The link must be a web address starting with http:// or https://.' };
    url = linkText;
    const body = cleanCaptureText(fields.text ?? '').trim();
    if (body !== '') text = body;
  } else {
    const classified = classifyCaptureInput(fields.text ?? '');
    url = classified.url;
    text = classified.text;
  }
  const title = clip(cleanCaptureText(fields.title ?? '').replace(/\s+/g, ' ').trim(), CAPTURE_LIMITS.title);
  const remark = cleanCaptureText(fields.remark ?? '').trim();
  if (url === undefined && text === undefined && fileCount === 0) return { ok: false, message: EMPTY_CAPTURE_MESSAGE };
  if (url !== undefined && url.length > CAPTURE_LIMITS.url) return { ok: false, message: 'That link is too long to capture.' };
  if (text !== undefined && text.length > CAPTURE_LIMITS.text) return { ok: false, message: 'That text is too long to capture in one go (256 KiB). Split it or add it as a file.' };
  if (remark.length > CAPTURE_LIMITS.remark) return { ok: false, message: 'The remark is too long (4,000 characters at most).' };
  if (fileCount > CAPTURE_LIMITS.files) return { ok: false, message: 'At most 50 files can be captured at once.' };
  return {
    ok: true,
    draft: {
      idempotencyKey: options.key,
      channel: options.channel,
      clientAt: (options.now ?? new Date()).toISOString(),
      ...(title === '' ? {} : { title }),
      ...(text === undefined ? {} : { text }),
      ...(url === undefined ? {} : { url }),
      ...(remark === '' ? {} : { remark }),
    },
  };
}

/** The wire envelope for a draft and the completed upload ids of its files (in the order of the files). */
export function toCaptureEnvelope(draft: CaptureDraft, uploadIds: readonly string[]): SaveSphereCaptureEnvelope {
  return {
    idempotencyKey: draft.idempotencyKey,
    channel: draft.channel,
    clientAt: draft.clientAt,
    ...(draft.title === undefined ? {} : { title: draft.title }),
    ...(draft.text === undefined ? {} : { text: draft.text }),
    ...(draft.url === undefined ? {} : { url: draft.url }),
    ...(uploadIds.length === 0 ? {} : { files: [...uploadIds] }),
    ...(draft.remark === undefined ? {} : { remark: draft.remark }),
  };
}

// ---- Keyboard ---------------------------------------------------------------------------------------------------------------------------------------

export type CaptureKeyAction = 'submit' | 'newline' | 'none';

/**
 * The capture box is a one-line field that grows: Enter saves it, Shift+Enter, Ctrl+Enter and Cmd+Enter insert a line break, Alt+Enter and Enter while an input method is composing do nothing (the IME
 * owns that key). The same rule as a chat field, so a pasted multi-line text is never sent half-written.
 */
export function captureKeyAction(event: { readonly key: string; readonly ctrlKey: boolean; readonly metaKey: boolean; readonly shiftKey: boolean; readonly altKey: boolean; readonly isComposing?: boolean }): CaptureKeyAction {
  if (event.key !== 'Enter' || event.isComposing === true) return 'none';
  if (event.altKey) return 'none';
  return event.ctrlKey || event.metaKey || event.shiftKey ? 'newline' : 'submit';
}

// ---- Query prefill (the bookmarklet's target) -------------------------------------------------------------------------------------------------------

export const PREFILL_LIMITS = { url: CAPTURE_LIMITS.url, title: CAPTURE_LIMITS.title, text: 100_000 } as const;

export interface CapturePrefill {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  /** `?popup=1`: the bookmarklet's compact window. */
  readonly popup: boolean;
  /** An address was sent but is not an http or https web link (or is too long): it is left out, and the page says so without showing it. */
  readonly urlIgnored: boolean;
  /** The text was cut to the prefill limit. */
  readonly truncated: boolean;
}

/**
 * Reads `?url=&title=&text=&popup=` from an address. Everything is untrusted text from a page the owner was on: control characters and bidi overrides are removed, each value is cut to its limit,
 * only the FIRST value of a repeated parameter is read, a `url` that is not a plain http(s) link (`javascript:`, `data:`, `file:`, userinfo) is dropped and never echoed, and the result is only ever
 * put into form fields and text nodes, never markup or an address.
 */
export function parseCapturePrefill(search: string | URLSearchParams): CapturePrefill {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  const rawUrl = cleanCaptureText(params.get('url') ?? '').trim();
  let url = '';
  let urlIgnored = false;
  if (rawUrl !== '') {
    const safe = rawUrl.length <= PREFILL_LIMITS.url && !/\s/.test(rawUrl) ? safeExternalUrl(rawUrl) : null;
    if (safe === null) urlIgnored = true;
    else url = rawUrl;
  }
  const title = clip(cleanCaptureText(params.get('title') ?? '').replace(/\s+/g, ' ').trim(), PREFILL_LIMITS.title);
  const rawText = cleanCaptureText(params.get('text') ?? '');
  const truncated = rawText.length > PREFILL_LIMITS.text;
  const text = clip(rawText, PREFILL_LIMITS.text).trim();
  return { url, title, text, popup: params.get('popup') === '1', urlIgnored, truncated };
}

// ---- The words --------------------------------------------------------------------------------------------------------------------------------------

/** The web capture states in the PD-164 vocabulary. `locally saved` is the queue's acknowledgement (Milestone 900); a direct submit (no queue) goes `pending upload`, then `saved to Hub` or `failed`. */
export type CaptureViewState = 'locally-saved' | 'pending-upload' | 'saved-to-hub' | 'failed';

export const captureStateLabel = (state: CaptureViewState): string => SAVE_STATE_LABELS[state];

export interface CaptureReceiptView {
  readonly state: 'saved-to-hub' | 'locally-saved';
  /** `saved to Hub` or `locally saved`. */
  readonly label: string;
  /** A fixed sentence; `Saved to inbox` for a new item, an honest one for something already held, and for a queued capture that it uploads when it can. */
  readonly message: string;
  /** The item once the Hub has answered; null for a capture that is only in the queue so far. */
  readonly itemId: string | null;
  readonly link: readonly string[] | null;
}

export const CAPTURE_QUEUED_MESSAGE = 'Saved on this device. It uploads to your Hub as soon as it can and waits under Waiting to upload until then.';

export function captureReceiptView(result: CaptureSubmitResult): CaptureReceiptView {
  if (isCaptureQueued(result)) return { state: 'locally-saved', label: captureStateLabel('locally-saved'), message: CAPTURE_QUEUED_MESSAGE, itemId: null, link: null };
  const message = result.outcome === 'seen-again' ? 'You already had this. The original is back in your inbox.' : 'Saved to inbox.';
  return { state: 'saved-to-hub', label: captureStateLabel('saved-to-hub'), message, itemId: result.itemId, link: ['/savesphere', result.itemId] };
}

/** The view for a share the Hub worker kept (`?shared=<key>`): it is in the queue, and no surface of this page made it. */
export function sharedCaptureView(): CaptureReceiptView {
  return { state: 'locally-saved', label: captureStateLabel('locally-saved'), message: 'Your share is saved on this device. It uploads to your Hub as soon as it can and waits under Waiting to upload until then.', itemId: null, link: null };
}

/** The sentence for `?share-error=<code>` (the closed set the Hub worker redirects with); an unknown code is the generic one. Never built from anything the sender wrote. */
export const SHARE_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  empty: 'The share had nothing to save: no text, link or file.',
  'too-large': 'That share was too large to keep in this browser (256 KiB of text, 100 MiB of files at most). Nothing was saved.',
  'too-many': 'That share had more than 50 files. Nothing was saved.',
  invalid: 'That share was not in a form this page can read. Nothing was saved.',
  unreadable: 'That share could not be read. Nothing was saved.',
  storage: 'This browser has no room left to keep the share. Free some space and share it again. Nothing was saved.',
  failed: 'That share could not be saved. Nothing was saved.',
};

export const shareErrorMessage = (code: string): string => SHARE_ERROR_MESSAGES[code] ?? SHARE_ERROR_MESSAGES['failed']!;

/** A key the worker or the page made (UUIDv7); anything else in `?shared=` is ignored and never shown. */
export const isSharedKey = (value: string | null): value is string => value !== null && /^[A-Za-z0-9_-]{8,128}$/.test(value);

export const CAPTURE_OFFLINE_MESSAGE = 'You are offline, so nothing was saved. Captures are not queued in this browser yet: send it again when you are back online.';

/** One line for a batch (drops): how many reached the Hub, how many are saved on this device and upload later (`queued`), and how many did not go. */
export function describeCaptureBatch(saved: number, failed: number, queued = 0): string {
  const noun = (n: number): string => (n === 1 ? '1 item' : `${n} items`);
  const parts: string[] = [];
  if (saved > 0) parts.push(`Saved ${noun(saved)} to inbox`);
  if (queued > 0) parts.push(`${saved > 0 ? 'saved' : 'Saved'} ${noun(queued)} on this device (${queued === 1 ? 'it uploads' : 'they upload'} to your Hub next)`);
  if (parts.length === 0) return failed === 0 ? 'Nothing to capture.' : `${noun(failed)} could not be saved. Nothing was added to your inbox.`;
  return failed === 0 ? `${parts.join('; ')}.` : `${parts.join('; ')}; ${failed} could not be saved.`;
}
