import { argon2, randomBytes } from 'node:crypto';
import { writeSync } from 'node:fs';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  EXPORT_VAULT_FORMAT_ID, EXPORT_VAULT_FORMAT_VERSION, EXPORT_VAULT_KDF_SALT_BYTES, EXPORT_VAULT_KEY_BYTES, EXPORT_VAULT_NONCE_BYTES, exportVaultFrameAad, frameBytes, splitVaultFrames,
} from '@dude-devtools/savesphere';
import type { ExportVaultHeader, ExportVaultItem, ExportVaultKdf } from '@dude-devtools/savesphere';

/**
 * The encrypted vault part (`vault.enc`, Milestone 885, PD-178). The format is `@dude-devtools/savesphere` `export/vault-frame.ts`; this is its Node implementation:
 * Argon2id (Node's own, memory in KiB) turns the owner's export passphrase and a random 16-byte salt into a 256-bit key, and every frame is an XChaCha20-Poly1305
 * record with its own random 24-byte nonce whose associated data binds the export id, the frame index and a final flag. The vault is decrypted ONE ITEM AT A TIME
 * (`VaultService.readAllForExport`), each item is sealed before the next is read, and the ciphertext frames are appended straight to a spool file: plaintext items,
 * the passphrase and the key exist only in memory, and the key is zeroed when the part is finished. Nothing here logs.
 */
export const EXPORT_VAULT_KDF_DEFAULT = { m: 65536, t: 3, p: 1 } as const;

export class VaultPartError extends Error {
  constructor(readonly reason: 'wrong-passphrase-or-damaged' | 'malformed') {
    super(reason === 'malformed' ? 'The vault part is malformed.' : 'The vault part could not be opened: wrong passphrase, or it was changed.');
    this.name = 'VaultPartError';
  }
}

export type DeriveExportKey = (passphrase: string, salt: Uint8Array, kdf: Pick<ExportVaultKdf, 'm' | 't' | 'p'>) => Promise<Uint8Array>;

/** Node's Argon2id behind the injectable seam (specs pass a cheap one; production uses this). The passphrase is NFKC-normalised first, like the backup passphrase. */
export const deriveExportVaultKey: DeriveExportKey = (passphrase, salt, kdf) =>
  new Promise<Uint8Array>((resolve, reject) => {
    argon2('argon2id', { message: passphrase.normalize('NFKC'), nonce: salt, parallelism: kdf.p, tagLength: EXPORT_VAULT_KEY_BYTES, memory: kdf.m, passes: kdf.t }, (error, key) => {
      if (error) reject(error);
      else resolve(new Uint8Array(key));
    });
  });

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

function sealFrame(key: Uint8Array, plaintext: Uint8Array, exportId: string, index: number, final: boolean): Uint8Array {
  const nonce = new Uint8Array(randomBytes(EXPORT_VAULT_NONCE_BYTES));
  const ciphertext = xchacha20poly1305(key, nonce, exportVaultFrameAad(exportId, index, final)).encrypt(plaintext);
  const out = new Uint8Array(nonce.length + ciphertext.length);
  out.set(nonce, 0);
  out.set(ciphertext, nonce.length);
  return frameBytes(out);
}

export interface VaultSealer {
  kdf: ExportVaultKdf;
  /** Seals the header frame for exactly `count` items; `writeFrame` receives the length-prefixed ciphertext frames in order, then one per added item. */
  begin(count: number): void;
  add(item: ExportVaultItem): void;
  /** Zeroes the key; throws unless exactly the announced number of items was added. */
  end(): void;
}

/** Derives the key and returns a sealer that streams frames to `writeFrame` (the spool file). `count` is the exact number of items that will be added. */
export async function createVaultSealer(options: {
  exportId: string; passphrase: string; kdf?: Pick<ExportVaultKdf, 'm' | 't' | 'p'>; derive?: DeriveExportKey; writeFrame: (frame: Uint8Array) => void;
}): Promise<VaultSealer> {
  const params = options.kdf ?? EXPORT_VAULT_KDF_DEFAULT;
  const salt = new Uint8Array(randomBytes(EXPORT_VAULT_KDF_SALT_BYTES));
  const key = await (options.derive ?? deriveExportVaultKey)(options.passphrase, salt, params);
  let index = 0;
  let added = 0;
  let expected = -1;
  const emit = (json: unknown, final: boolean): void => {
    const plain = encoder.encode(JSON.stringify(json));
    try { options.writeFrame(sealFrame(key, plain, options.exportId, index, final)); } finally { plain.fill(0); }
    index += 1;
  };
  return {
    kdf: { name: 'argon2id', m: params.m, t: params.t, p: params.p, salt: b64(salt) },
    begin(count) {
      expected = count;
      const header: ExportVaultHeader = { format: EXPORT_VAULT_FORMAT_ID, version: EXPORT_VAULT_FORMAT_VERSION, items: count };
      emit(header, count === 0);
    },
    add(item) {
      if (expected < 0 || added >= expected) throw new Error('export-vault-count-mismatch');
      added += 1;
      emit(item, added === expected);
    },
    end() {
      key.fill(0);
      if (added !== expected) throw new Error('export-vault-count-mismatch');
    },
  };
}

/** Appends frames to a file descriptor synchronously (the spool of ciphertext). */
export const frameWriterFor = (fd: number): ((frame: Uint8Array) => void) => (frame) => {
  let at = 0;
  while (at < frame.length) at += writeSync(fd, frame, at, frame.length - at);
};

/** Opens a `vault.enc` with the passphrase: every frame is authenticated against the export id, its index and the final flag; a missing, extra, reordered or truncated frame fails. */
export async function openVaultPart(options: {
  bytes: Uint8Array; exportId: string; passphrase: string; kdf: Pick<ExportVaultKdf, 'm' | 't' | 'p'> & { salt: string }; derive?: DeriveExportKey;
}): Promise<{ header: ExportVaultHeader; items: ExportVaultItem[] }> {
  const frames = splitVaultFrames(options.bytes);
  if (frames === null) throw new VaultPartError('malformed');
  const key = await (options.derive ?? deriveExportVaultKey)(options.passphrase, new Uint8Array(Buffer.from(options.kdf.salt, 'base64')), options.kdf);
  try {
    const open = (frame: Uint8Array, index: number): unknown => {
      const final = index === frames.length - 1;
      let plain: Uint8Array;
      try {
        plain = xchacha20poly1305(key, frame.subarray(0, EXPORT_VAULT_NONCE_BYTES), exportVaultFrameAad(options.exportId, index, final)).decrypt(frame.subarray(EXPORT_VAULT_NONCE_BYTES));
      } catch {
        throw new VaultPartError('wrong-passphrase-or-damaged');
      }
      try { return JSON.parse(decoder.decode(plain)) as unknown; } catch { throw new VaultPartError('malformed'); } finally { plain.fill(0); }
    };
    const header = open(frames[0]!, 0) as ExportVaultHeader;
    if (header.format !== EXPORT_VAULT_FORMAT_ID || header.version !== EXPORT_VAULT_FORMAT_VERSION || header.items !== frames.length - 1) throw new VaultPartError('malformed');
    return { header, items: frames.slice(1).map((frame, i) => open(frame, i + 1) as ExportVaultItem) };
  } finally {
    key.fill(0);
  }
}
