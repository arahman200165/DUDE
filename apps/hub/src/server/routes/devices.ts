import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { Db } from '@dude-devtools/sqlite-store';
import {
  ConfirmApply, ConfirmPreview, DeviceIdParams, DeviceInfo, DeviceListResponse, DeviceRenameRequest, DeviceSelfUpdate, ErrorEnvelope, HUB_API_PREFIX,
  NotificationsAccessRequest, OkResponse, OwnerBearerRequest, OwnerBearerResponse, PairingCodeRequest, PairingCodeResponse, RecoveryTrustRequest, displayPairingCode, formatPairingString, isPublicCaDomain,
} from '@dude-devtools/contracts/hub';
import { emitRevoked } from '../../auth/hub-events.js';
import { getOwner } from '../../auth/owner.js';
import type { OwnerContext } from '../../auth/owner-auth.js';
import { checkOwnerPassword } from '../../auth/owner-password-check.js';
import { createRequireStepUp } from '../../auth/step-up.js';
import { createSession } from '../../auth/sessions.js';
import { createPairingCode } from '../../devices/pairing.js';
import {
  activeKeyIds, deactivateDevice, getDevice, isDeviceActive, listDevices, renameDevice, setNotificationsAccess, setRecoveryTrust, updateSelf,
} from '../../devices/registry.js';
import { audit } from '../../security/audit.js';
import { ConfirmationStore } from '../../security/confirmation-store.js';
import type { HostGuard } from '../../security/host-guard.js';
import { checkThrottleKeys, lockedReply, recordFailureKeys, recordSuccessKeys, throttleKeys } from '../../security/throttle.js';
import { envelope } from '../errors.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface DeviceRouteOptions {
  db: Db;
  now: () => number;
  confirmations: ConfirmationStore;
  requireOwner: Preparer;
  requireDevice: Preparer;
  hostGuard: HostGuard;
  /** The current serving pin (changes after a rotation). */
  spkiSha256: () => string;
  isDeviceOnline?: (deviceId: string) => boolean;
  /** `exposure.canonicalOrigin`: the origin pairing hands out instead of the request Host. */
  canonicalOrigin?: string;
  /**
   * The managed tunnel's host name while tunnel mode is on (Milestone 838). A pairing code issued for exactly this host gets the pin-free `public-ca`
   * pairing string (`dude-pair:v2:...`), because the Cloudflare edge's certificate is CA-issued and not pinnable; every other host keeps the pinned form.
   */
  tunnelHostname?: string;
}

export const REVOKE_DEVICE_ACTION = 'devices.revoke';

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');
const ipOf = (request: FastifyRequest): string => request.ip || 'unknown';

/** Splits a Host header into its hostname (IPv6 stays bracketed) and port (443 when omitted). */
export function splitHostHeader(hostHeader: string): { hostname: string; port: number } {
  const bracket = hostHeader.startsWith('[') ? hostHeader.indexOf(']') : -1;
  const colon = bracket >= 0 ? (hostHeader[bracket + 1] === ':' ? bracket + 1 : -1) : hostHeader.lastIndexOf(':');
  if (colon < 0) return { hostname: hostHeader, port: 443 };
  const port = Number(hostHeader.slice(colon + 1));
  return { hostname: hostHeader.slice(0, colon), port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 443 };
}

/**
 * Credential types: owner cookie/bearer session (pairing codes, registry management), device token (`/devices/self`,
 * owner bearer exchange). A device credential never grants owner rights and vice versa.
 */
export function registerDeviceRoutes(app: FastifyInstance, options: DeviceRouteOptions): void {
  const { db, now } = options;
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const P = `${HUB_API_PREFIX}/devices`;
  const requireStepUp = createRequireStepUp(now);
  const nostore = (reply: FastifyReply): void => void reply.header('Cache-Control', 'no-store');
  const changed = (deviceId: string, change: 'enrolled' | 'renamed' | 'revoked' | 'unenrolled' | 'recovery-trust' | 'updated'): void => {
    app.hubEvents.emit('device-registry-changed', { deviceId, change });
  };

  const checkPassword = (request: FastifyRequest, reply: FastifyReply, password: string, actor: { kind: 'owner' | 'device'; id: string }): Promise<boolean> =>
    checkOwnerPassword({ db, now }, request, reply, password, actor);

  // --- Owner ---------------------------------------------------------------------------------------------------

  typed.post(
    `${HUB_API_PREFIX}/pairing-codes`,
    {
      preHandler: [options.requireOwner, requireStepUp],
      schema: { body: PairingCodeRequest, response: { 200: PairingCodeResponse, 400: ErrorEnvelope, 401: ErrorEnvelope, 403: ErrorEnvelope, 404: ErrorEnvelope, 409: ErrorEnvelope } },
    },
    async (request, reply) => {
      nostore(reply);
      const ctx = request.owner as OwnerContext;
      const requested = splitHostHeader(request.headers.host ?? '');
      // An explicit body.host (owner choice, checked against the Host allowlist below) wins over the configured canonical origin.
      const canonical = request.body.host === undefined && options.canonicalOrigin !== undefined ? splitHostHeader(new URL(options.canonicalOrigin).host) : undefined;
      const { hostname, port } = canonical ?? requested;
      const host = request.body.host ?? hostname;
      if (request.body.host !== undefined && !options.hostGuard.isAllowed(`${host.toLowerCase()}:${port}`)) {
        return reply.code(400).send(envelope('bad-request', 'That host is not one of this Hub\'s allowed host names.'));
      }
      const reattachDeviceId = request.body.reattachDeviceId;
      if (reattachDeviceId !== undefined) {
        // A re-attach code is only for a desktop device that a Hub restore left awaiting re-pair (PD-072).
        const target = getDevice(db, reattachDeviceId);
        if (!target || target.kind !== 'desktop') return reply.code(404).send(envelope('not-found', 'No such device.'));
        if (target.needsRePair !== true || target.revokedAt !== null || target.unenrolledAt !== null) {
          return reply.code(409).send(envelope('conflict', 'That device is not waiting to be paired again.'));
        }
      }
      const created = createPairingCode(db, ctx.sessionHash, now(), reattachDeviceId);
      audit(db, {
        event: 'pairing.created', outcome: 'success', actorKind: 'owner', actorId: ctx.ownerId, ip: ipOf(request),
        detail: { host, expiresAt: created.expiresAt, ...(reattachDeviceId !== undefined ? { reattach: true } : {}) }, now: now(),
      });
      const tunnelDomain = options.tunnelHostname?.toLowerCase();
      const publicCa = tunnelDomain !== undefined && isPublicCaDomain(tunnelDomain) && host.toLowerCase() === tunnelDomain;
      return reply.code(200).send({
        reattachDeviceId: reattachDeviceId ?? null,
        pairingCode: displayPairingCode(created.code),
        pairingString: publicCa
          ? formatPairingString({ trustMode: 'public-ca', host: tunnelDomain, port, code: created.code })
          : formatPairingString({ host, port, code: created.code, spkiSha256: options.spkiSha256() }),
        expiresAt: created.expiresAt,
        hubUrl: `https://${host}${port === 443 ? '' : `:${port}`}`,
        spkiSha256: options.spkiSha256(),
        ...(publicCa ? { trustMode: 'public-ca' as const, trustDomain: tunnelDomain } : {}),
      });
    },
  );

  typed.get(
    P,
    { preHandler: options.requireOwner, schema: { response: { 200: DeviceListResponse, 401: ErrorEnvelope, 403: ErrorEnvelope } } },
    async (request, reply) => {
      nostore(reply);
      const ctx = request.owner as OwnerContext;
      return reply.code(200).send(listDevices(db, ctx.deviceId).map((d) => ({ ...d, online: options.isDeviceOnline?.(d.deviceId) ?? false })));
    },
  );

  typed.patch(
    `${P}/:deviceId`,
    {
      preHandler: options.requireOwner,
      schema: { params: DeviceIdParams, body: DeviceRenameRequest, response: { 200: DeviceInfo, 400: ErrorEnvelope, 401: ErrorEnvelope, 403: ErrorEnvelope, 404: ErrorEnvelope } },
    },
    async (request, reply) => {
      nostore(reply);
      const ctx = request.owner as OwnerContext;
      const displayName = request.body.displayName.trim();
      if (displayName.length === 0) return reply.code(400).send(envelope('bad-request', 'The display name cannot be empty.'));
      if (!renameDevice(db, request.params.deviceId, displayName)) return reply.code(404).send(envelope('not-found', 'No such device.'));
      audit(db, { event: 'device.renamed', outcome: 'success', actorKind: 'owner', actorId: ctx.ownerId, ip: ipOf(request), detail: { deviceId: request.params.deviceId }, now: now() });
      changed(request.params.deviceId, 'renamed');
      return reply.code(200).send(getDevice(db, request.params.deviceId, ctx.deviceId) as DeviceInfo);
    },
  );

  const revokeDigest = (deviceId: string): string => sha256Hex(`${deviceId}\n${activeKeyIds(db, deviceId).join(',')}`);

  typed.post(
    `${P}/:deviceId/revoke/preview`,
    {
      preHandler: options.requireOwner,
      schema: { params: DeviceIdParams, response: { 200: ConfirmPreview, 401: ErrorEnvelope, 403: ErrorEnvelope, 404: ErrorEnvelope } },
    },
    async (request, reply) => {
      nostore(reply);
      const ctx = request.owner as OwnerContext;
      const { deviceId } = request.params;
      const device = getDevice(db, deviceId);
      if (!device || device.revokedAt !== null || device.unenrolledAt !== null) return reply.code(404).send(envelope('not-found', 'No such active device.'));
      const at = now();
      const confirmToken = options.confirmations.issue({ action: REVOKE_DEVICE_ACTION, digest: revokeDigest(deviceId), bindingId: ctx.sessionHash, now: at });
      return reply.code(200).send({
        confirmToken, expiresAt: ConfirmationStore.expiresAt(at),
        summary: { action: REVOKE_DEVICE_ACTION, deviceId, displayName: device.displayName, keys: activeKeyIds(db, deviceId).length },
      });
    },
  );

  typed.post(
    `${P}/:deviceId/revoke`,
    {
      preHandler: options.requireOwner,
      schema: { params: DeviceIdParams, body: ConfirmApply, response: { 200: OkResponse, 401: ErrorEnvelope, 403: ErrorEnvelope, 404: ErrorEnvelope, 409: ErrorEnvelope } },
    },
    async (request, reply) => {
      nostore(reply);
      const ctx = request.owner as OwnerContext;
      const { deviceId } = request.params;
      const result = options.confirmations.consumeDetailed({
        token: request.body.confirmToken, action: REVOKE_DEVICE_ACTION, digest: revokeDigest(deviceId), bindingId: ctx.sessionHash, now: now(),
      });
      if (result === 'invalid') return reply.code(403).send(envelope('forbidden', 'The confirmation is missing, expired or already used.'));
      if (result === 'digest-mismatch') return reply.code(409).send(envelope('conflict', 'The device changed since the preview.'));
      const outcome = deactivateDevice(db, deviceId, 'revoked', now());
      if (outcome === null) return reply.code(404).send(envelope('not-found', 'No such active device.'));
      audit(db, {
        event: 'device.revoked', outcome: 'success', actorKind: 'owner', actorId: ctx.ownerId, ip: ipOf(request),
        detail: { deviceId, endedCredentials: outcome.revokedTokens, revokedSessions: outcome.revokedSessions.length }, now: now(),
      });
      emitRevoked(app, outcome.revokedSessions, 'device-revoked');
      app.hubEvents.emit('device-revoked', { deviceId });
      changed(deviceId, 'revoked');
      return reply.code(200).send({ ok: true });
    },
  );

  typed.put(
    `${P}/:deviceId/recovery-trust`,
    {
      preHandler: options.requireOwner,
      schema: { params: DeviceIdParams, body: RecoveryTrustRequest, response: { 200: DeviceInfo, 401: ErrorEnvelope, 403: ErrorEnvelope, 404: ErrorEnvelope, 423: ErrorEnvelope } },
    },
    async (request, reply) => {
      nostore(reply);
      const ctx = request.owner as OwnerContext;
      const { deviceId } = request.params;
      if (await checkPassword(request, reply, request.body.password, { kind: 'owner', id: ctx.ownerId })) return reply;
      if (!isDeviceActive(db, deviceId) || !setRecoveryTrust(db, deviceId, request.body.trusted)) return reply.code(404).send(envelope('not-found', 'No such active device.'));
      audit(db, {
        event: 'device.recovery-trust-changed', outcome: 'success', actorKind: 'owner', actorId: ctx.ownerId, ip: ipOf(request),
        detail: { deviceId, trusted: request.body.trusted }, now: now(),
      });
      changed(deviceId, 'recovery-trust');
      return reply.code(200).send(getDevice(db, deviceId, ctx.deviceId) as DeviceInfo);
    },
  );

  // The notification-reader grant (PD-110): owner with step-up, desktop rows only. It lets the device list, read and dismiss notifications
  // and receive notification events, and nothing else; revoking or unenrolling the device ends it.
  typed.put(
    `${P}/:deviceId/notifications-access`,
    {
      preHandler: [options.requireOwner, requireStepUp],
      schema: { params: DeviceIdParams, body: NotificationsAccessRequest, response: { 200: DeviceInfo, 400: ErrorEnvelope, 401: ErrorEnvelope, 403: ErrorEnvelope, 404: ErrorEnvelope, 409: ErrorEnvelope } },
    },
    async (request, reply) => {
      nostore(reply);
      const ctx = request.owner as OwnerContext;
      const { deviceId } = request.params;
      const target = getDevice(db, deviceId);
      if (!target) return reply.code(404).send(envelope('not-found', 'No such device.'));
      if (target.kind !== 'desktop') return reply.code(400).send(envelope('bad-request', 'Notification access can only be granted to a desktop device.'));
      if (target.revokedAt !== null || target.unenrolledAt !== null || !setNotificationsAccess(db, deviceId, request.body.enabled)) {
        return reply.code(409).send(envelope('conflict', 'That device is no longer enrolled.'));
      }
      audit(db, {
        event: 'device.notifications-access-changed', outcome: 'success', actorKind: 'owner', actorId: ctx.ownerId, ip: ipOf(request),
        detail: { deviceId, enabled: request.body.enabled }, now: now(),
      });
      changed(deviceId, 'updated');
      return reply.code(200).send(getDevice(db, deviceId, ctx.deviceId) as DeviceInfo);
    },
  );

  // --- Device --------------------------------------------------------------------------------------------------

  typed.get(
    `${P}/self`,
    { preHandler: options.requireDevice, schema: { response: { 200: DeviceInfo, 401: ErrorEnvelope, 403: ErrorEnvelope } } },
    async (request, reply) => {
      nostore(reply);
      const id = request.device!.deviceId;
      return reply.code(200).send(getDevice(db, id, id) as DeviceInfo);
    },
  );

  typed.patch(
    `${P}/self`,
    {
      preHandler: options.requireDevice,
      schema: { body: DeviceSelfUpdate, response: { 200: DeviceInfo, 401: ErrorEnvelope, 403: ErrorEnvelope } },
    },
    async (request, reply) => {
      nostore(reply);
      const id = request.device!.deviceId;
      updateSelf(db, id, request.body);
      if (request.body.displayName !== undefined) {
        audit(db, { event: 'device.renamed', outcome: 'success', actorKind: 'device', actorId: id, ip: ipOf(request), detail: { deviceId: id }, now: now() });
      }
      changed(id, 'updated');
      return reply.code(200).send(getDevice(db, id, id) as DeviceInfo);
    },
  );

  typed.post(
    `${P}/self/unenroll`,
    { preHandler: options.requireDevice, schema: { response: { 200: OkResponse, 401: ErrorEnvelope, 403: ErrorEnvelope } } },
    async (request, reply) => {
      nostore(reply);
      const id = request.device!.deviceId;
      const outcome = deactivateDevice(db, id, 'unenrolled', now());
      if (outcome === null) return reply.code(401).send(envelope('unauthorized', 'Device authentication is required.'));
      audit(db, {
        event: 'device.unenrolled', outcome: 'success', actorKind: 'device', actorId: id, ip: ipOf(request),
        detail: { deviceId: id, endedCredentials: outcome.revokedTokens, revokedSessions: outcome.revokedSessions.length }, now: now(),
      });
      emitRevoked(app, outcome.revokedSessions, 'device-unenrolled');
      app.hubEvents.emit('device-unenrolled', { deviceId: id });
      changed(id, 'unenrolled');
      return reply.code(200).send({ ok: true });
    },
  );

  typed.post(
    `${HUB_API_PREFIX}/auth/owner/bearer`,
    {
      preHandler: options.requireDevice,
      schema: { body: OwnerBearerRequest, response: { 200: OwnerBearerResponse, 401: ErrorEnvelope, 403: ErrorEnvelope, 423: ErrorEnvelope } },
    },
    async (request, reply) => {
      nostore(reply);
      const deviceId = request.device!.deviceId;
      if (await checkPassword(request, reply, request.body.password, { kind: 'device', id: deviceId })) return reply;
      const owner = getOwner(db);
      if (owner === null) return reply.code(401).send(envelope('unauthorized', 'Authentication is required.'));
      const ua = request.headers['user-agent'];
      const created = createSession(db, {
        ownerId: owner.ownerId, kind: 'bearer', deviceId, userAgent: typeof ua === 'string' ? ua : undefined, ip: ipOf(request), now: now(),
      });
      audit(db, { event: 'owner.sign-in', outcome: 'success', actorKind: 'owner', actorId: owner.ownerId, ip: ipOf(request), detail: { via: 'device', deviceId }, now: now() });
      return reply.code(200).send({
        accessToken: created.token, expiresAt: created.record.absoluteExpiresAt, owner: { ownerId: owner.ownerId, displayName: owner.displayName },
      });
    },
  );
}
