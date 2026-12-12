import type { ScanAnswer } from './model';
import type { ScanFs } from './pending';


/**
 * The spy factory (`vi.fn`), handed in by the spec: a source file may not import the test runner (the mobile boundary check allows only declared dependencies outside specs), so every spec that builds a
 * fake Hub calls `useSpies(vi.fn)` once at the top.
 */
type SpyFactory = (impl: (...args: any[]) => any) => any;
let spy: SpyFactory = () => { throw new Error('call useSpies(vi.fn) at the top of the spec'); };
export const useSpies = (factory: SpyFactory): void => { spy = factory; };

/**
 * Fakes for the scanner replay matrix (32-SS4, Milestone 982, Track B gate): an in-memory scan directory layer and a programmable Hub attach port that both write ONE shared call log, so a spec can assert
 * the order of effects ("the manifest is rewritten before the page file goes, the page file goes only after the Hub took the page"). Specs only; production code never imports this file.
 */
export const SCAN_A = '0123456789abcdef0123456789abcdef';
export const SCAN_B = 'fedcba9876543210fedcba9876543210';
export const SCAN_C = '00112233445566778899aabbccddeeff';
export const NOTE = 'note-0123456789';
export const DAY_MS = 24 * 60 * 60 * 1000;

/** A tiny valid JPEG header: SOI, an SOF0 frame of 640 x 480. */
export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0x01, 0xe0, 0x02, 0x80, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);

export const answerOf = (id = SCAN_A, pages = 2, over: Partial<ScanAnswer> = {}): ScanAnswer => ({
  status: 'ok', reason: null, scanId: id,
  pages: Array.from({ length: pages }, (_, i) => `/data/user/0/app/files/savesphere-scan/${id}/page-${String(i + 1).padStart(3, '0')}.jpg`),
  pdf: `/data/user/0/app/files/savesphere-scan/${id}/scan.pdf`,
  ...over,
});

/** The files the native module leaves in one scan directory. */
export const scanFiles = (pages = 2): Record<string, string> => ({ ...Object.fromEntries(Array.from({ length: pages }, (_, i) => [`page-${String(i + 1).padStart(3, '0')}.jpg`, 'x'])), 'scan.pdf': 'x' });

export const pageSha = (n: number): string => (n.toString(16).padStart(2, '0')).repeat(32);

export interface FakeScanFs extends ScanFs {
  readonly dirs: Map<string, Map<string, string>>;
  /** `op:id[/file]` of every mutation and every read of a manifest, in order, shared with the attach port when `log` is passed in. */
  readonly log: string[];
  /** Milliseconds each directory is "old" (default 0). */
  readonly ages: Record<string, number>;
  /** Names `list()` answers in addition to the directories (hostile entries). */
  readonly extraNames: string[];
  /** Throws from the matching mutation (`write:`, `remove-file:`, `remove-scan:` prefix match on `op:id[/file]`) once. */
  failOnce(match: (entry: string) => boolean, error?: Error): void;
}

export function createFakeScanFs(initial: Record<string, Record<string, string>> = {}, log: string[] = []): FakeScanFs {
  const dirs = new Map(Object.entries(initial).map(([id, files]) => [id, new Map(Object.entries(files))]));
  const ages: Record<string, number> = {};
  const extraNames: string[] = [];
  let failure: { match: (entry: string) => boolean; error: Error } | null = null;
  const note = (entry: string): void => {
    if (failure?.match(entry)) { const { error } = failure; failure = null; throw error; }
    log.push(entry);
  };
  return {
    dirs, log, ages, extraNames,
    failOnce: (match, error = new Error('disk failure')) => { failure = { match, error }; },
    list: async () => [...dirs.keys(), ...extraNames],
    readManifest: async id => dirs.get(id)?.get('pending.json') ?? null,
    writeManifest: async (id, text) => { note(`write:${id}`); dirs.get(id)?.set('pending.json', text); },
    removeScan: async id => { note(`remove-scan:${id}`); dirs.delete(id); },
    removeFile: async (id, file) => { note(`remove-file:${id}/${file}`); dirs.get(id)?.delete(file); },
    ageMs: async id => ages[id] ?? 0,
    uriOf: async (id, file) => `file:///data/user/0/app/files/savesphere-scan/${id}/${file}`,
    size: async uri => { const [, id, file] = /scan\/([0-9a-f]{32})\/(.+)$/.exec(uri) ?? []; return dirs.get(id!)?.has(file!) ? 1234 : null; },
    head: async () => JPEG,
    sha256: async uri => { const n = Number(/page-(\d{3})\.jpg$/.exec(uri)?.[1] ?? 0); return n === 0 ? null : pageSha(n); },
  };
}

/** An error the way the Milestone 972 upload path reports it. */
export const transientError = (): Error => Object.assign(new Error('network request failed'), { code: 'unavailable' });
export const refusedError = (status = 403): Error => Object.assign(new Error('refused'), { status });
export const notEnrolledError = (): Error => Object.assign(new Error('not paired'), { code: 'not-enrolled' });

export type PageBehaviour = 'ok' | 'transient' | 'refused' | 'not-enrolled';

/**
 * The Hub's attach port. `behave(pageFile, attempt)` decides what each upload of a page does (attempt counts uploads of that page from 1); the default is a healthy Hub. Logs `upload:<file>` when an upload
 * is accepted or refused and `attach:<file>` when the attachment row is added (a transient failure logs `upload-failed:<file>`).
 */
export function createFakeAttach(log: string[] = [], behave: (file: string, attempt: number) => PageBehaviour = () => 'ok') {
  const attempts = new Map<string, number>();
  const fileOf = (uri: string): string => uri.slice(uri.lastIndexOf('/') + 1);
  const uploads = new Map<string, string>();
  const attach = {
    upload: spy(async (input: { uri: string; size: number; name: string; mime: string }) => {
      const file = fileOf(input.uri);
      const attempt = (attempts.get(file) ?? 0) + 1;
      attempts.set(file, attempt);
      const behaviour = behave(file, attempt);
      if (behaviour === 'transient') { log.push(`upload-failed:${file}`); throw transientError(); }
      if (behaviour === 'not-enrolled') { log.push(`upload-failed:${file}`); throw notEnrolledError(); }
      if (behaviour === 'refused') { log.push(`upload-refused:${file}`); throw refusedError(); }
      log.push(`upload:${file}`);
      const uploadId = `up-${file}-${attempt}`;
      uploads.set(uploadId, file);
      return { uploadId };
    }),
    addAttachment: spy(async (_item: string, body: { uploadId: string; name: string }) => {
      log.push(`attach:${uploads.get(body.uploadId) ?? body.uploadId}`);
      return { sha256: 'z', name: body.name };
    }),
  };
  return { attach, attempts, uploadedFiles: (): string[] => log.filter(entry => entry.startsWith('attach:')).map(entry => entry.slice(7)) };
}

export const pagesOf = (fs: FakeScanFs, id: string): string[] => [...(fs.dirs.get(id)?.keys() ?? [])].filter(name => name.startsWith('page-')).sort();
