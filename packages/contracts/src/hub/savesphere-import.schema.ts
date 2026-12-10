import Type, { type Static } from 'typebox';
import { HUB_SAVESPHERE_PATH, SAVESPHERE_ID_PATTERN } from './savesphere-notes.schema.js';

/**
 * The SaveSphere verified import (32-SS2, Milestone 886, PD-138, PD-178, PD-179). The owner imports a package that DUDE-DevTools's own export (Milestone 885) wrote. The
 * package is a `.tar.gz` the owner has already uploaded through the resumable upload routes (`POST /api/v1/uploads`, `complete`): the import routes name that
 * upload, so a package of any size arrives without a new body path. Nothing is read from the Markdown copies; a note is rebuilt from its exact Yjs state.
 *
 * Credential: the OWNER on every route (owner cookie with CSRF in the browser, owner bearer on desktop). A device token is 403, the Android vault token is 403,
 * an ingest token or anything else 401. Every response, errors included, carries `Cache-Control: no-store`.
 *
 * - `POST /import/preview`        VERIFIES the package first (manifest self-hash, every part's size and SHA-256, path safety, structure and every note state, the
 *                                 format version, the PD-161 ceilings) and reports counts, whether the vault part is present, what the library already holds and which
 *                                 ids would collide. It writes nothing and audits nothing on success, and issues a single-use 60-second token bound to the SESSION and to
 *                                 the package (its SHA-256). A package that fails verification is refused (400 `import-refused`) with audit `savesphere.import-refused`.
 * - `POST /import`                starts the import (202, status `running`): the token, the same `uploadId` and a `mode`. STEP-UP is always required. `into-empty` (the
 *                                 default) needs a library with no items, collections or tags and keeps every id and timestamp; `merge-as-copies` into a library that
 *                                 already holds something gives every imported item and collection a NEW UUIDv7, rewrites the links and the wikilinks inside notes to the
 *                                 new ids and never overwrites or changes anything that exists. The whole library part commits in ONE transaction or not at all; the
 *                                 originals are streamed into the blob store (SHA-256 re-verified) before it. One import runs at a time (409 `import-in-progress`).
 *                                 A package that holds the vault needs the owner's `exportPassphrase`, an UNLOCKED vault on this Hub and step-up; without a passphrase the
 *                                 vault part is skipped ONLY when `skipVault` is true, otherwise the request is refused (400 `passphrase-required`). A wrong passphrase, or a
 *                                 part that was changed, fails the job with nothing imported. Audit `savesphere.import-completed` (counts only) or
 *                                 `savesphere.import-refused` (one closed reason code, never content or names).
 * - `GET  /import/jobs`           the jobs, newest first.
 * - `GET  /import/jobs/:id`       one job (poll it while `running`).
 *
 * History, the search index and replica state are never in a package; the import rebuilds passages, links and the full-text index from the notes' states.
 */
export const HUB_SAVESPHERE_IMPORT_PATH = `${HUB_SAVESPHERE_PATH}/import`;
export const HUB_SAVESPHERE_IMPORT_PATHS = {
  preview: `${HUB_SAVESPHERE_IMPORT_PATH}/preview`,
  create: HUB_SAVESPHERE_IMPORT_PATH,
  jobs: `${HUB_SAVESPHERE_IMPORT_PATH}/jobs`,
} as const;
export const saveSphereImportJobPath = (id: string): string => `${HUB_SAVESPHERE_IMPORT_PATHS.jobs}/${encodeURIComponent(id)}`;

/** The confirmation action of an import and its consequence class tags (the vocabulary of `@dude-devtools/domain` `ConsequenceClass`). */
export const SAVESPHERE_IMPORT_ACTION = 'savesphere.import';
export const SAVESPHERE_IMPORT_CONSEQUENCE_CLASS = ['database-write', 'filesystem-write'] as const;
/** With the vault part: the import also writes the owner's secrets into this Hub's vault. */
export const SAVESPHERE_IMPORT_VAULT_CONSEQUENCE_CLASS = ['database-write', 'filesystem-write', 'secret-management'] as const;
export const SAVESPHERE_IMPORT_MODES = ['into-empty', 'merge-as-copies'] as const;
export type SaveSphereImportMode = (typeof SAVESPHERE_IMPORT_MODES)[number];
export const SAVESPHERE_IMPORT_STATUSES = ['running', 'complete', 'failed'] as const;
export type SaveSphereImportStatus = (typeof SAVESPHERE_IMPORT_STATUSES)[number];
/** Import jobs kept (the oldest finished ones are dropped). */
export const SAVESPHERE_IMPORT_MAX_RETAINED = 25;

/**
 * The closed reason codes of a refused or failed import: what `import_jobs.error` holds and what the `savesphere.import-refused` audit row carries. Never a title,
 * a name, a path or a message. Verification: `not-a-package` (not a readable package: gzip, tar or format id), `unsupported-version`, `manifest-invalid`,
 * `manifest-tampered` (the self-hash differs), `unsafe-path`, `duplicate-path`, `part-damaged` (a listed part missing, of another size or checksum, or an unlisted
 * file), `structure-invalid`, `state-invalid`, `state-too-large` (PD-161 state ceiling), `limit-exceeded` (a PD-161 or item limit). Request and library:
 * `library-not-empty`, `vault-passphrase-required`, `vault-passphrase-wrong` (also a changed part), `vault-part-invalid`, `vault-unavailable`, `vault-full`. Writing:
 * `blob-corrupt`, `write-failed`, `interrupted`, `failed`.
 */
export const SAVESPHERE_IMPORT_REFUSALS = [
  'not-a-package', 'unsupported-version', 'manifest-invalid', 'manifest-tampered', 'unsafe-path', 'duplicate-path', 'part-damaged', 'structure-invalid', 'state-invalid',
  'state-too-large', 'limit-exceeded', 'library-not-empty', 'vault-passphrase-required', 'vault-passphrase-wrong', 'vault-part-invalid', 'vault-unavailable', 'vault-full',
  'blob-corrupt', 'write-failed', 'interrupted', 'failed',
] as const;
export type SaveSphereImportRefusal = (typeof SAVESPHERE_IMPORT_REFUSALS)[number];

const Id = Type.String({ pattern: SAVESPHERE_ID_PATTERN });
const Instant = Type.String({ minLength: 1, maxLength: 40 });
const Count = Type.Integer({ minimum: 0 });
const strEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ type: 'string', enum: [...values] });
const UploadId = Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' });

export const SaveSphereImportPreviewRequest = Type.Object({ uploadId: UploadId }, { additionalProperties: false });
export type SaveSphereImportPreviewRequest = Static<typeof SaveSphereImportPreviewRequest>;

export const SaveSphereImportRequest = Type.Object(
  {
    uploadId: UploadId,
    /** Default `into-empty`. */
    mode: Type.Optional(strEnum(SAVESPHERE_IMPORT_MODES)),
    /** Needed when the package holds the vault and `skipVault` is not true. Never stored, logged or audited. */
    exportPassphrase: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    /** Leave the vault part out. Only valid without `exportPassphrase`. */
    skipVault: Type.Optional(Type.Boolean()),
    confirmToken: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);
export type SaveSphereImportRequest = Static<typeof SaveSphereImportRequest>;

export const SaveSphereImportSummary = Type.Object({
  action: Type.String(),
  exportId: Type.String(),
  createdAt: Instant,
  formatVersion: Count,
  packageBytes: Count,
  /** SHA-256 of the uploaded package (what the token is bound to). */
  packageSha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  items: Count,
  notes: Count,
  files: Count,
  trashedItems: Count,
  collections: Count,
  tags: Count,
  links: Count,
  attachments: Count,
  /** Distinct original files and their total size. */
  originals: Count,
  originalBytes: Count,
  /** The vault part: whether it is in the package, how many items it holds, and that it needs the export passphrase. */
  vault: Type.Object({ present: Type.Boolean(), items: Count, passphraseRequired: Type.Boolean() }),
  /** What this Hub's library holds now. `empty` is true when it has no items, collections or tags. */
  library: Type.Object({ empty: Type.Boolean(), items: Count, collections: Count, tags: Count }),
  /** How many ids of the package already exist here: `into-empty` is refused when the library is not empty, `merge-as-copies` gives every imported item a new id. */
  conflicts: Type.Object({ items: Count, collections: Count, attachments: Count, links: Count }),
  /** The modes this library allows now. */
  modes: Type.Object({ intoEmpty: Type.Boolean(), mergeAsCopies: Type.Boolean() }),
  /** Whether an import is running now. */
  running: Type.Boolean(),
});
export type SaveSphereImportSummary = Static<typeof SaveSphereImportSummary>;

export const SaveSphereImportPreview = Type.Object({
  confirmToken: Type.String(),
  expiresAt: Type.String(),
  consequenceClass: Type.Array(Type.String()),
  summary: SaveSphereImportSummary,
});
export type SaveSphereImportPreview = Static<typeof SaveSphereImportPreview>;

export const SaveSphereImportJob = Type.Object({
  id: Id,
  status: strEnum(SAVESPHERE_IMPORT_STATUSES),
  mode: strEnum(SAVESPHERE_IMPORT_MODES),
  createdAt: Instant,
  finishedAt: Type.Union([Instant, Type.Null()]),
  /** The export id from the package manifest (an identifier, not content). */
  exportId: Type.Union([Type.String(), Type.Null()]),
  items: Count,
  collections: Count,
  tags: Count,
  links: Count,
  attachments: Count,
  originals: Count,
  /** Whether vault items were imported, and how many. */
  includesVault: Type.Boolean(),
  vaultItems: Count,
  /** The package size. */
  bytes: Count,
  /** One of `SAVESPHERE_IMPORT_REFUSALS` when `status` is `failed`. */
  error: Type.Union([Type.String(), Type.Null()]),
});
export type SaveSphereImportJob = Static<typeof SaveSphereImportJob>;

export const SaveSphereImportJobsResponse = Type.Object({ jobs: Type.Array(SaveSphereImportJob), retainLimit: Count });
export type SaveSphereImportJobsResponse = Static<typeof SaveSphereImportJobsResponse>;

export const SaveSphereImportJobParams = Type.Object({ id: Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }) });
export type SaveSphereImportJobParams = Static<typeof SaveSphereImportJobParams>;
