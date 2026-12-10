import type { SaveSphereBookmark } from '@dude-devtools/contracts/hub';
import { saveSphereBlobHref } from './savesphere-view-model';

/**
 * The bookmark view's pure model (32-SS3, Milestone 899, PD-182, PD-190, PD-191): the safe link, the words for the fetch and archive states and their closed error codes, and what the
 * Refetch and Archive original controls may do. Every sentence here is fixed text keyed by the Hub's closed codes: nothing the page said or a fetch failed with is ever shown verbatim.
 */

/** Only `http` and `https` are ever linked (never `javascript:`, `data:`, `file:` or anything else), and a link with a userinfo part is not. Null means "show the text, link nothing". */
export function safeExternalUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.length > 8192) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username !== '' || url.password !== '') return null;
    return url.href;
  } catch {
    return null;
  }
}

export function bookmarkHost(bookmark: Pick<SaveSphereBookmark, 'url' | 'finalUrl'>): string | null {
  for (const candidate of [bookmark.finalUrl, bookmark.url]) {
    const safe = safeExternalUrl(candidate);
    if (safe !== null) return new URL(safe).hostname.replace(/^www\./, '');
  }
  return null;
}

/** Where the bookmark's link goes: the page it ended up at, falling back to the captured URL. */
export const bookmarkLink = (bookmark: Pick<SaveSphereBookmark, 'url' | 'finalUrl'>): string | null => safeExternalUrl(bookmark.finalUrl) ?? safeExternalUrl(bookmark.url);

export interface StateText {
  /** The one word the chip shows (color is never the only cue). */
  readonly label: string;
  readonly tone: 'neutral' | 'ok' | 'warn' | 'error';
  /** A fixed sentence: what it means and what the owner can do. */
  readonly detail: string;
}

const FETCH_ERRORS: Readonly<Record<string, string>> = {
  disabled: 'Automatic link fetching is switched off.',
  'not-html': 'The link is not a web page (a file or an image), so there was no page to read.',
  'too-large': 'The page is too large to read.',
  compressed: 'The page was sent compressed, which is not read.',
  'http-4xx': 'The site refused the request (a 4xx answer).',
  'http-5xx': 'The site had an error (a 5xx answer) every time it was tried.',
  'rate-limited': 'The site asked to be contacted less often.',
  dns: 'The address could not be found.',
  timeout: 'The site did not answer in time.',
  network: 'The connection failed.',
  scheme: 'Only http and https links are fetched.',
  port: 'Only the standard web ports are fetched.',
  userinfo: 'A link with a name or password in it is not fetched.',
  'host-name': 'That host name is not fetched (it is local or internal).',
  address: 'That address is not a public web address, so it was not fetched.',
  'bad-url': 'The link is not a valid web address.',
  'bad-redirect': 'The page redirected somewhere that is not allowed.',
  'too-many-redirects': 'The page redirected too many times.',
};

export function describeFetch(bookmark: Pick<SaveSphereBookmark, 'fetchState' | 'fetchError' | 'fetchedAt'>): StateText {
  const why = bookmark.fetchError === null ? null : FETCH_ERRORS[bookmark.fetchError] ?? 'The fetch did not finish.';
  switch (bookmark.fetchState) {
    case 'pending':
      return { label: 'Fetching', tone: 'neutral', detail: 'The Hub is reading the page for its title, description and text. This page refreshes by itself.' };
    case 'done':
      return { label: 'Fetched', tone: 'ok', detail: 'The Hub read the page.' };
    case 'skipped':
      return { label: 'Not fetched', tone: 'neutral', detail: `${why ?? 'The page was not fetched.'} You can fetch it now with Refetch.` };
    case 'blocked':
      return { label: 'Blocked', tone: 'warn', detail: `${why ?? 'The Hub refused to fetch this address.'} Nothing was requested.` };
    case 'failed':
      return { label: 'Failed', tone: 'error', detail: `${why ?? 'The page could not be read.'} Refetch tries again.` };
  }
}

const ARCHIVE_ERRORS: Readonly<Record<string, string>> = {
  disabled: 'Archive original is switched off on your Hub.',
  'needs-yt-dlp': 'Needs yt-dlp: install it on the Hub machine and set its path in the Hub settings.',
  'needs-js-runtime': 'Needs a JavaScript runtime: set the path of deno, node, bun or quickjs in the Hub settings (YouTube needs one).',
  'host-not-allowed': 'This site is not on the list of video and social platforms that can be archived.',
  address: 'That address is not a public web address, so it was not archived.',
  'needs-sign-in': 'Not available without signing in: the platform wants an account, and DUDE-DevTools never uses one.',
  unsupported: 'yt-dlp could not handle this link.',
  timeout: 'The download took longer than the time limit.',
  'too-large': 'The download was larger than the size limit.',
  'no-file': 'The download finished but produced no file.',
  failed: 'The download failed.',
};

export type ArchiveStateName = SaveSphereBookmark['archiveState'];

export function describeArchive(bookmark: Pick<SaveSphereBookmark, 'archiveState' | 'archiveError'>): StateText {
  const why = bookmark.archiveError === null ? null : ARCHIVE_ERRORS[bookmark.archiveError] ?? 'The archive did not finish.';
  switch (bookmark.archiveState) {
    case 'none':
      return { label: 'Not archived', tone: 'neutral', detail: 'Saves the video or post itself on your Hub, with the yt-dlp you installed. It runs only when you ask, one at a time.' };
    case 'pending':
      return { label: 'Archiving', tone: 'neutral', detail: 'Queued or downloading on the Hub. This can take a while for a long video; this page refreshes by itself.' };
    case 'done':
      return { label: 'Archived', tone: 'ok', detail: 'The original is saved with this bookmark (see Attachments).' };
    case 'refused':
      return { label: 'Not possible', tone: 'warn', detail: why ?? 'The Hub could not run the archive.' };
    case 'failed':
      return { label: 'Failed', tone: 'error', detail: `${why ?? 'The archive failed.'} Archive original tries again.` };
  }
}

/** Archive original may be asked for unless one is running or finished; a refused or failed one is asked again on purpose. */
export const canRequestArchive = (bookmark: Pick<SaveSphereBookmark, 'archiveState'>): boolean => bookmark.archiveState === 'none' || bookmark.archiveState === 'failed' || bookmark.archiveState === 'refused';

/** Whether the page should keep re-reading the bookmark because a Hub job is still working on it. */
export const isBookmarkBusy = (bookmark: Pick<SaveSphereBookmark, 'fetchState' | 'archiveState'>): boolean => bookmark.fetchState === 'pending' || bookmark.archiveState === 'pending';

/** The same-origin URL of the bookmark's icon or preview image, or null (no image, or a malformed hash). The cookie authenticates the request; the Hub serves only raster images here. */
export const bookmarkImageHref = (sha256: string | null): string | null => (sha256 === null ? null : saveSphereBlobHref(sha256));

const SNAPSHOT_ERRORS: Readonly<Record<string, string>> = {
  'no-article': 'The page has no article-like text to keep (it may be a video, an app or a page that needs a script).',
  unavailable: 'The saved text could not be read back from the Hub right now.',
  timeout: 'Reading the page text took too long.',
  'too-large': 'The page is too large to keep its text.',
};

export const describeSnapshotError = (code: string | null): string | null => (code === null ? null : SNAPSHOT_ERRORS[code] ?? 'The page text could not be saved.');

/** The Hub reaches the owner's own link; this sentence is on the control so the owner knows what Refetch and Archive do. */
export const REFETCH_HINT = 'Refetch asks your Hub to read the page again.';

export const BOOKMARK_NEEDS_HUB = 'The bookmark page details, the saved page text and Archive original need the Hub. Open DUDE-DevTools from your Hub in a browser to see them; your notes below are still yours.';

/** Caps how much saved text the page draws at first (the Hub keeps up to about 2 MiB); the rest is one click away. */
export const SNAPSHOT_RENDER_CHARS = 60_000;
