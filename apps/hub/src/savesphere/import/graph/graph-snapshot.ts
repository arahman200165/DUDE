/**
 * The Graph snapshot (32-SS3, Milestone 918): what a Graph run's fetch hands to the ordinary parse. The network half of a OneNote or Teams import runs in the Hub, throttled, over a long time; the untrusted
 * half (reading page HTML, converting it, validating and bounding the staged items) must run where every importer runs: in the memory-limited parse worker, through `emit`. The bridge is a ZIP the Hub
 * assembles from what it fetched, kept as the run's archive blob, which the `onenote` and `teams` importers read like any export. The importer never trusts it more than an upload (the same archive safety layer,
 * the same caps, JSON read under byte limits), so an uploaded file that imitates a snapshot can do no more than the owner's own import of their own data.
 *
 * Layout (the manifest is the FIRST entry; for a page its resources and ink come before its HTML, so a streaming reader holds one page at a time):
 * - `graph/manifest.json`: `{ v: 1, kind: 'onenote' | 'teams', account: 'personal' | 'work', accountRef, pages?, chat? }`;
 * - OneNote: `graph/res/<n>-<k>.bin` (resource k of page n), `graph/ink/<n>.xml`, `graph/pages/<n>.html`;
 * - Teams: `graph/messages.json`, an array of messages, oldest first.
 */
export const SNAPSHOT_MANIFEST_PATH = 'graph/manifest.json';
export const SNAPSHOT_MESSAGES_PATH = 'graph/messages.json';
export const snapshotPagePath = (n: number): string => `graph/pages/${n}.html`;
export const snapshotInkPath = (n: number): string => `graph/ink/${n}.xml`;
export const snapshotResourcePath = (n: number, k: number): string => `graph/res/${n}-${k}.bin`;

export const SNAPSHOT_VERSION = 1;
export const SNAPSHOT_MANIFEST_MAX_BYTES = 64 * 1024 * 1024;
export const SNAPSHOT_MESSAGES_MAX_BYTES = 256 * 1024 * 1024;

export type SnapshotPageState = 'fetched' | 'failed' | 'not-fetched' | 'unchanged';

export interface SnapshotResource {
  id: string;
  file: string;
  size: number;
  sha256: string;
  mediaType: string | null;
}

export interface SnapshotPage {
  /** Its number in `graph/pages/<n>.html`. */
  n: number;
  id: string;
  title: string;
  /** Notebook, section groups and section, outermost first. */
  path: string[];
  created: string | null;
  modified: string | null;
  state: SnapshotPageState;
  /** A closed code for a failed page (`page-gone`, `page-too-large`, `page-unreadable`). */
  detail?: string;
  html?: string;
  ink?: string;
  resources?: SnapshotResource[];
  /** Resources the page names that were not stored (gone, too large): the HTML link becomes "(attachment missing)". */
  missingResources?: number;
}

export interface SnapshotManifest {
  v: typeof SNAPSHOT_VERSION;
  kind: 'onenote' | 'teams';
  account: 'personal' | 'work';
  /** The first 32 hex characters of the connection's account hash: stable across exports, never an address. */
  accountRef: string;
  pages?: SnapshotPage[];
  /** Teams: the number of messages in `graph/messages.json`. */
  messages?: number;
}

/** One message of the Teams snapshot (oldest first in the file). */
export interface SnapshotMessage {
  id: string;
  /** ISO instant of the creation, or null. */
  at: string | null;
  contentType: 'text' | 'html';
  content: string;
  attachments: Array<{ name: string; url: string | null }>;
}
