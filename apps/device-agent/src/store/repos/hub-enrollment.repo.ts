import type { Db } from '@dude-devtools/sqlite-store';
import type { HubTrust, HubTrustMode } from '@dude-devtools/contracts/hub';

/** Internal row, including the DPAPI-wrapped device key. Never leaves the agent process. */
export interface HubEnrollmentRow {
  state: 'enrolled' | 'revoked';
  hubInstanceId: string;
  environmentId: string;
  hubUrl: string;
  protocolVersion: number;
  spkiActive: string;
  certActivePem: string;
  spkiNext: string | null;
  certNextPem: string | null;
  /** Reverse-proxy leaf pins the Hub advertised (active plus next); accepted besides `spkiActive`/`spkiNext`. */
  proxySpkis: string[];
  /** Highest Hub authority epoch seen (PD-071); only ever raised. */
  authorityEpoch: number;
  /**
   * How this device verifies the Hub (Milestone 838): `pinned` (the SPKI pins above) or `public-ca` (public CA chain and host name for `trustDomain`,
   * no pin). Written only by `saveEnrollment`, which only enrollment and the confirmed reconnect call: nothing a Hub says changes it.
   */
  trustMode: HubTrustMode;
  /** The one public domain trusted through the CA chain; non-null exactly when `trustMode` is `public-ca`. */
  trustDomain: string | null;
  keyId: string;
  publicKey: Uint8Array;
  wrappedPrivateKey: Uint8Array;
  enrolledAt: string;
  lastContactAt: string | null;
  revokedAt: string | null;
  updatedAt: string;
}

/** The key-material-free projection that RPC and the renderer may see. */
export interface PublicHubEnrollment {
  state: 'enrolled' | 'revoked';
  hubInstanceId: string;
  environmentId: string;
  hubUrl: string;
  protocolVersion: number;
  spkiActive: string;
  spkiNext: string | null;
  enrolledAt: string;
  lastContactAt: string | null;
  revokedAt: string | null;
  authorityEpoch: number;
  trustMode: HubTrustMode;
  trustDomain: string | null;
}

export type NewHubEnrollment = Omit<HubEnrollmentRow, 'state' | 'spkiNext' | 'certNextPem' | 'proxySpkis' | 'lastContactAt' | 'revokedAt' | 'updatedAt' | 'authorityEpoch' | 'trustMode' | 'trustDomain'>
  & { authorityEpoch?: number; trustMode?: HubTrustMode; trustDomain?: string | null };

/** The trust of a row, as the comparable value the confirmation checks use. */
export const trustOf = (e: Pick<HubEnrollmentRow, 'trustMode' | 'trustDomain'>): HubTrust => ({ mode: e.trustMode, domain: e.trustMode === 'public-ca' ? e.trustDomain : null });

interface RawRow {
  state: 'enrolled' | 'revoked'; hub_instance_id: string; environment_id: string; hub_url: string; protocol_version: number;
  spki_active: string; cert_active_pem: string; spki_next: string | null; cert_next_pem: string | null; key_id: string;
  public_key: Uint8Array; wrapped_private_key: Uint8Array; enrolled_at: string; last_contact_at: string | null;
  revoked_at: string | null; updated_at: string; proxy_spkis: string; authority_epoch: number; trust_mode: string; trust_domain: string | null;
}

const SPKI_PIN = /^[A-Za-z0-9_-]{43}$/;
const parsePins = (json: string | null | undefined): string[] => {
  try {
    const value: unknown = JSON.parse(json ?? '[]');
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && SPKI_PIN.test(v)) : [];
  } catch { return []; }
};

/** Internal read, includes the wrapped key. */
export function getEnrollment(db: Db): HubEnrollmentRow | null {
  const r = db.prepare('SELECT * FROM hub_enrollment WHERE id = 1').get() as unknown as RawRow | undefined;
  if (!r) return null;
  return {
    state: r.state, hubInstanceId: r.hub_instance_id, environmentId: r.environment_id, hubUrl: r.hub_url, protocolVersion: Number(r.protocol_version),
    spkiActive: r.spki_active, certActivePem: r.cert_active_pem, spkiNext: r.spki_next, certNextPem: r.cert_next_pem, keyId: r.key_id,
    publicKey: r.public_key, wrappedPrivateKey: r.wrapped_private_key, enrolledAt: r.enrolled_at, lastContactAt: r.last_contact_at,
    revokedAt: r.revoked_at, updatedAt: r.updated_at, proxySpkis: parsePins(r.proxy_spkis),
    authorityEpoch: Number(r.authority_epoch) >= 1 ? Number(r.authority_epoch) : 1,
    // Anything but an exact `public-ca` with a domain reads as the default pinned mode (a damaged value never widens trust).
    ...(r.trust_mode === 'public-ca' && typeof r.trust_domain === 'string' && r.trust_domain.length > 0
      ? { trustMode: 'public-ca' as const, trustDomain: r.trust_domain }
      : { trustMode: 'pinned' as const, trustDomain: null }),
  };
}

export function publicEnrollment(db: Db): PublicHubEnrollment | null {
  const e = getEnrollment(db);
  if (!e) return null;
  return {
    state: e.state, hubInstanceId: e.hubInstanceId, environmentId: e.environmentId, hubUrl: e.hubUrl, protocolVersion: e.protocolVersion,
    spkiActive: e.spkiActive, spkiNext: e.spkiNext, enrolledAt: e.enrolledAt, lastContactAt: e.lastContactAt, revokedAt: e.revokedAt,
    authorityEpoch: e.authorityEpoch, trustMode: e.trustMode, trustDomain: e.trustDomain,
  };
}

/** Replaces any existing enrollment with a fresh 'enrolled' one. */
export function saveEnrollment(db: Db, e: NewHubEnrollment, now: Date): void {
  const iso = now.toISOString();
  // A `public-ca` enrollment must name its domain; anything else is stored as the default pinned mode.
  const publicCa = e.trustMode === 'public-ca' && typeof e.trustDomain === 'string' && e.trustDomain.length > 0;
  if (e.trustMode === 'public-ca' && !publicCa) throw new Error('A public-CA enrollment needs its domain.');
  db.prepare(
    `INSERT OR REPLACE INTO hub_enrollment (id, state, hub_instance_id, environment_id, hub_url, protocol_version, spki_active, cert_active_pem,
       spki_next, cert_next_pem, key_id, public_key, wrapped_private_key, enrolled_at, last_contact_at, revoked_at, updated_at, authority_epoch, trust_mode, trust_domain)
     VALUES (1, 'enrolled', ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
  ).run(
    e.hubInstanceId, e.environmentId, e.hubUrl, e.protocolVersion, e.spkiActive, e.certActivePem, e.keyId, e.publicKey, e.wrappedPrivateKey, e.enrolledAt, iso,
    Math.max(1, Math.trunc(e.authorityEpoch ?? 1)), publicCa ? 'public-ca' : 'pinned', publicCa ? e.trustDomain! : null,
  );
}

/** Keeps the row (so the UI can say "revoked, re-pair") but marks it unusable. */
export function markRevoked(db: Db, now: Date): boolean {
  const iso = now.toISOString();
  return Number(db.prepare("UPDATE hub_enrollment SET state = 'revoked', revoked_at = ?, updated_at = ? WHERE id = 1 AND state = 'enrolled'").run(iso, iso).changes) > 0;
}

export function clearEnrollment(db: Db): boolean {
  return Number(db.prepare('DELETE FROM hub_enrollment WHERE id = 1').run().changes) > 0;
}

/** Stage the rotated Hub certificate pin (dual-pin rotation). */
export function setNextPin(db: Db, spki: string, certPem: string, now: Date): boolean {
  return Number(db.prepare('UPDATE hub_enrollment SET spki_next = ?, cert_next_pem = ?, updated_at = ? WHERE id = 1').run(spki, certPem, now.toISOString()).changes) > 0;
}

/** Makes the staged pin the active one. False when nothing is staged. */
export function promoteNextPin(db: Db, now: Date): boolean {
  return Number(db.prepare(
    `UPDATE hub_enrollment SET spki_active = spki_next, cert_active_pem = cert_next_pem, spki_next = NULL, cert_next_pem = NULL, updated_at = ?
     WHERE id = 1 AND spki_next IS NOT NULL AND cert_next_pem IS NOT NULL`,
  ).run(now.toISOString()).changes) > 0;
}

export function touchContact(db: Db, now: Date): boolean {
  const iso = now.toISOString();
  return Number(db.prepare('UPDATE hub_enrollment SET last_contact_at = ?, updated_at = ? WHERE id = 1').run(iso, iso).changes) > 0;
}

/** Replaces the accepted reverse-proxy pin set (what the Hub advertises now). True when it changed. */
export function setProxyPins(db: Db, spkis: readonly string[], now: Date): boolean {
  const next = [...new Set(spkis.filter((s) => SPKI_PIN.test(s)))].sort();
  const current = getEnrollment(db);
  if (!current || JSON.stringify([...current.proxySpkis].sort()) === JSON.stringify(next)) return false;
  return Number(db.prepare('UPDATE hub_enrollment SET proxy_spkis = ?, updated_at = ? WHERE id = 1').run(JSON.stringify(next), now.toISOString()).changes) > 0;
}

/** Raises the stored Hub authority epoch (never lowers it). True when it changed. */
export function raiseAuthorityEpoch(db: Db, epoch: number, now: Date): boolean {
  if (!Number.isInteger(epoch) || epoch < 1) return false;
  return Number(db.prepare('UPDATE hub_enrollment SET authority_epoch = ?, updated_at = ? WHERE id = 1 AND authority_epoch < ?').run(epoch, now.toISOString(), epoch).changes) > 0;
}

/** Adds one announced proxy pin to the accepted set. */
export function addProxyPin(db: Db, spki: string, now: Date): boolean {
  const current = getEnrollment(db);
  return current !== null && !current.proxySpkis.includes(spki) && setProxyPins(db, [...current.proxySpkis, spki], now);
}
