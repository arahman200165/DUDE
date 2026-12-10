import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  EXPORT_VAULT_FORMAT_ID, EXPORT_VAULT_FORMAT_VERSION, EXPORT_VAULT_FRAME_MAX_BYTES, EXPORT_VAULT_NONCE_BYTES, EXPORT_VAULT_TAG_BYTES, exportVaultFrameAad,
} from '@dude-devtools/savesphere';
import type { ExportVaultHeader, ExportVaultItem, ExportVaultKdf } from '@dude-devtools/savesphere';
import { VaultPartError, deriveExportVaultKey } from '../export/vault-part.js';
import type { DeriveExportKey } from '../export/vault-part.js';

/**
 * Reads the encrypted vault part of an export package for the importer (Milestone 886, PD-178). The part is a spooled FILE (never held whole in memory): the frames are read
 * one at a time with synchronous reads, so the vault import can feed `VaultService.importItems` from inside the one synchronous savesphere.db transaction while at most ONE decrypted
 * item exists at a time. Every frame is authenticated with its index, the export id and a final flag that is true only for the last frame of the FILE, so a dropped, duplicated,
 * reordered, truncated or foreign frame, a wrong passphrase and a changed byte all fail the same way (`wrong-passphrase-or-damaged`); a structure that is not frames, or a frame that
 * decrypts to something that is not a vault item, is `malformed`. The key is derived once (Argon2id, injectable) and zeroed by `close`. Nothing here logs or keeps plaintext.
 */
export interface VaultFileReader {
  /** Items announced by the authenticated header. */
  readonly count: number;
  /** Decrypts every frame in order and hands each item to `visit` (the importer's validation). Throws `VaultPartError`. */
  verify(visit: (item: ExportVaultItem) => void): void;
  /** The items, decrypted lazily one at a time (call after `verify`). Throws `VaultPartError` from `next()`. */
  items(): Generator<ExportVaultItem>;
  /** Zeroes the key. */
  close(): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const decoder = new TextDecoder('utf-8', { fatal: true });

function isVaultItem(value: unknown): value is ExportVaultItem {
  if (!isRecord(value)) return false;
  if (typeof value['id'] !== 'string' || typeof value['type'] !== 'string' || typeof value['title'] !== 'string') return false;
  if (typeof value['createdAt'] !== 'string' || typeof value['updatedAt'] !== 'string' || !(value['trashedAt'] === null || typeof value['trashedAt'] === 'string')) return false;
  const fields = value['fields'];
  return isRecord(fields) && Object.values(fields).every((v) => typeof v === 'string');
}

export async function openVaultFile(options: {
  file: string; exportId: string; passphrase: string; kdf: Pick<ExportVaultKdf, 'm' | 't' | 'p'> & { salt: string }; derive?: DeriveExportKey;
}): Promise<VaultFileReader> {
  const size = statSync(options.file).size;
  const key = await (options.derive ?? deriveExportVaultKey)(options.passphrase, new Uint8Array(Buffer.from(options.kdf.salt, 'base64')), options.kdf);

  /** Frames in order: `[index, nonce+ciphertext, final]`, reading the file as it goes. */
  function* frames(): Generator<{ index: number; body: Buffer; final: boolean }> {
    const fd = openSync(options.file, 'r');
    try {
      let at = 0;
      let index = 0;
      const prefix = Buffer.alloc(4);
      while (at < size) {
        if (at + 4 > size || readSync(fd, prefix, 0, 4, at) !== 4) throw new VaultPartError('malformed');
        const length = prefix.readUInt32BE(0);
        at += 4;
        if (length < EXPORT_VAULT_NONCE_BYTES + EXPORT_VAULT_TAG_BYTES || length > EXPORT_VAULT_FRAME_MAX_BYTES || at + length > size) throw new VaultPartError('malformed');
        const body = Buffer.alloc(length);
        let got = 0;
        while (got < length) {
          const n = readSync(fd, body, got, length - got, at + got);
          if (n <= 0) throw new VaultPartError('malformed');
          got += n;
        }
        at += length;
        yield { index, body, final: at >= size };
        index += 1;
      }
      if (index === 0) throw new VaultPartError('malformed');
    } finally {
      closeSync(fd);
    }
  }

  function open(frame: { index: number; body: Buffer; final: boolean }): unknown {
    let plain: Uint8Array;
    try {
      plain = xchacha20poly1305(key, frame.body.subarray(0, EXPORT_VAULT_NONCE_BYTES), exportVaultFrameAad(options.exportId, frame.index, frame.final)).decrypt(frame.body.subarray(EXPORT_VAULT_NONCE_BYTES));
    } catch {
      throw new VaultPartError('wrong-passphrase-or-damaged');
    }
    try { return JSON.parse(decoder.decode(plain)) as unknown; } catch { throw new VaultPartError('malformed'); } finally { plain.fill(0); }
  }

  /** Walks the file: the header first, then each item; checks the announced count at the end. */
  function* walk(): Generator<ExportVaultItem> {
    let header: ExportVaultHeader | undefined;
    let items = 0;
    for (const frame of frames()) {
      const json = open(frame);
      if (frame.index === 0) {
        if (!isRecord(json) || json['format'] !== EXPORT_VAULT_FORMAT_ID || json['version'] !== EXPORT_VAULT_FORMAT_VERSION || typeof json['items'] !== 'number' || !Number.isSafeInteger(json['items']) || json['items'] < 0) throw new VaultPartError('malformed');
        header = json as unknown as ExportVaultHeader;
        continue;
      }
      if (!isVaultItem(json)) throw new VaultPartError('malformed');
      items += 1;
      yield json;
    }
    if (header === undefined || header.items !== items) throw new VaultPartError('malformed');
  }

  // The header is read now, so a wrong passphrase fails here (and never later, mid-import).
  let count = -1;
  for (const frame of frames()) {
    const json = open(frame);
    if (frame.index !== 0 || !isRecord(json) || typeof json['items'] !== 'number') throw new VaultPartError('malformed');
    count = json['items'];
    break;
  }

  return {
    get count() { return count; },
    verify(visit) { for (const item of walk()) visit(item); },
    items: walk,
    close() { key.fill(0); },
  };
}
