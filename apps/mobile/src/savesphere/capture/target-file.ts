import type { HubTrustMode } from '@dude-devtools/contracts/hub';
import type { MobileHubEnrollment, MobileHubPersistence } from '../../hub/types';
import { publicCaDomainOf } from '../../hub/trust';

/**
 * `dude-uploader/target.json` (32-SS3, Milestone 902, PD-186 "The target file"): what a background uploader with no JavaScript needs to reach and authenticate to the Hub, because it cannot
 * read SQLite. JavaScript writes it after enrollment, rewrites it after every enrollment save that changes pins, trust or authority (the worker fails closed on a stale pin and stops), and
 * clears it on disconnect and re-pairing. The file lives in the no-backup files directory and is written natively (`setCaptureUploadTarget`, atomic, validated again by Kotlin).
 *
 * It holds only what is public or opaque: the Hub URL, the pins (hashes of the Hub's public certificate), the public-CA domain, the device and Hub instance ids, the authority epoch and
 * the opaque Keystore reference of the signing key. NEVER a token, a seed, a pairing code, a signature or any secret: those stay in the Keystore, in memory, or nowhere. A spec fails if a
 * field is added without being listed here.
 */
export const UPLOADER_TARGET_VERSION = 1;

export interface UploaderTarget {
  readonly version: typeof UPLOADER_TARGET_VERSION;
  readonly hubUrl: string;
  readonly trustMode: HubTrustMode;
  /** The pins of a `pinned` Hub; empty for `public-ca`. */
  readonly pins: readonly string[];
  /** The one domain a `public-ca` Hub is verified against; null for `pinned`. */
  readonly publicCaDomain: string | null;
  readonly deviceId: string;
  readonly hubInstanceId: string;
  readonly authorityEpoch: number;
  readonly keyRef: string;
}

/** The keys of the file, in the order they are written. The privacy spec compares against this list. */
export const UPLOADER_TARGET_FIELDS = ['version', 'hubUrl', 'trustMode', 'pins', 'publicCaDomain', 'deviceId', 'hubInstanceId', 'authorityEpoch', 'keyRef'] as const;

/** The target of an enrollment. `public-ca` keeps no pins even if the record has stale ones (the mode comes from the stored record only). */
export function uploaderTargetOf(enrollment: MobileHubEnrollment): UploaderTarget {
  const publicCaDomain = publicCaDomainOf(enrollment);
  return {
    version: UPLOADER_TARGET_VERSION,
    hubUrl: enrollment.hubUrl,
    trustMode: publicCaDomain === null ? 'pinned' : 'public-ca',
    pins: publicCaDomain === null ? [...enrollment.pins] : [],
    publicCaDomain,
    deviceId: enrollment.deviceId,
    hubInstanceId: enrollment.hubInstanceId,
    authorityEpoch: enrollment.authorityEpoch,
    keyRef: enrollment.keyRef,
  };
}
/** The exact text of the file (stable key order, so "did it change" is a string comparison). */
export const serializeUploaderTarget = (target: UploaderTarget): string => JSON.stringify(target, UPLOADER_TARGET_FIELDS as unknown as string[]);

/** The native side: `setCaptureUploadTarget` and `clearCaptureUploadTarget` of `src/hub/native.ts`. */
export interface UploaderTargetPort {
  write(json: string): Promise<void>;
  clear(): Promise<void>;
}

export interface UploaderTargetWriter {
  /**
   * Makes the file say what `enrollment` says (or removes it for `null`). Writes only when it differs from what this writer last wrote successfully, so calling it after every enrollment save
   * is cheap. A failed write is remembered as "unknown" and the next call writes again; it never throws (a storage hiccup must not break pairing or sync).
   */
  sync(enrollment: MobileHubEnrollment | null): Promise<void>;
}

export function createUploaderTargetWriter(port: UploaderTargetPort): UploaderTargetWriter {
  // `undefined` = unknown (nothing written yet, or the last write failed); `null` = the file is cleared.
  let written: string | null | undefined;
  let chain: Promise<void> = Promise.resolve();
  return {
    sync(enrollment) {
      // An enrollment record the trust rules refuse (a corrupt mode or domain) has no valid target: the file is removed, so the worker fails closed.
      let wanted: string | null = null;
      try { wanted = enrollment === null ? null : serializeUploaderTarget(uploaderTargetOf(enrollment)); } catch { wanted = null; }
      // Calls run one after another, so an older write can never land after a newer one.
      chain = chain.then(async () => {
        if (written === wanted) return;
        try {
          if (wanted === null) await port.clear();
          else await port.write(wanted);
          written = wanted;
        } catch {
          written = undefined;
        }
      });
      return chain;
    },
  };
}

/**
 * Wraps the enrollment persistence so the target file follows every enrollment write: a commit after pairing, and a save after a trust refresh or an authority change (the places pins and
 * the epoch change). The wrapped store is called FIRST and its failure is not hidden; the file is written only for an enrollment that is stored. Nothing else about the persistence changes.
 */
export function withUploaderTarget(persistence: MobileHubPersistence, writer: UploaderTargetWriter): MobileHubPersistence {
  return {
    readEnrollment: () => persistence.readEnrollment(),
    readPendingAttempt: () => persistence.readPendingAttempt(),
    savePendingAttempt: (attempt) => persistence.savePendingAttempt(attempt),
    clearPendingAttempt: () => persistence.clearPendingAttempt(),
    async commitEnrollment(enrollment) {
      await persistence.commitEnrollment(enrollment);
      await writer.sync(enrollment);
    },
    async saveEnrollment(enrollment) {
      await persistence.saveEnrollment(enrollment);
      await writer.sync(enrollment);
    },
  };
}
