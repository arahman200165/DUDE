import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { QUICK_CAPTURE_GRANTS_MAX, QUICK_CAPTURE_GRANT_TTL_MS } from './quick-capture-contract';
import type { QuickCaptureAttachment } from './quick-capture-contract';

/**
 * File grants for the quick-capture window (32-SS3, Milestone 901, PD-188). The window's page never holds a path: a path enters main only from the preload's `getPathForFile` on a
 * dropped `File` or from a native dialog, and becomes an opaque grant id the page can show and send back. A grant is bound to this store (one per window), single use, expires after
 * ten minutes and is dropped whenever the window hides. `resolve` returns the paths for a `submit` only when EVERY id is live, so a replayed, expired, guessed or foreign id refuses the
 * whole capture instead of capturing less than the owner attached.
 */

interface Grant { readonly path: string; readonly name: string; readonly size: number; readonly expiresAt: number }

export interface GrantStoreOptions { now?: () => number; randomId?: () => string; ttlMs?: number; max?: number }

export interface GrantStore {
  /** Describes a path (it must be a regular file) and grants it; null when it is not a regular file or the store is full. */
  add(path: string): Promise<QuickCaptureAttachment | null>;
  /** The paths for these ids in order, or null when any is unknown, expired or repeated. Does not consume them. */
  resolve(ids: readonly string[]): string[] | null;
  /** Consumes ids after a successful save. */
  consume(ids: readonly string[]): void;
  release(id: string): boolean;
  clear(): void;
  readonly size: number;
}

export function createGrantStore(options: GrantStoreOptions = {}): GrantStore {
  const now = options.now ?? Date.now;
  const newId = options.randomId ?? ((): string => randomBytes(24).toString('base64url'));
  const ttl = options.ttlMs ?? QUICK_CAPTURE_GRANT_TTL_MS;
  const max = options.max ?? QUICK_CAPTURE_GRANTS_MAX;
  const grants = new Map<string, Grant>();

  const prune = (): void => { const t = now(); for (const [id, g] of grants) if (g.expiresAt <= t) grants.delete(id); };

  return {
    async add(path) {
      prune();
      if (grants.size >= max) return null;
      let info;
      try { info = await stat(path); } catch { return null; }
      if (!info.isFile()) return null;
      if (grants.size >= max) return null;
      const id = newId();
      const name = basename(path) || 'file';
      grants.set(id, { path, name, size: info.size, expiresAt: now() + ttl });
      return { grantId: id, name, size: info.size };
    },
    resolve(ids) {
      prune();
      const paths: string[] = [];
      const seen = new Set<string>();
      for (const id of ids) {
        const g = grants.get(id);
        if (g === undefined || seen.has(id)) return null;
        seen.add(id);
        paths.push(g.path);
      }
      return paths;
    },
    consume(ids) { for (const id of ids) grants.delete(id); },
    release(id) { return grants.delete(id); },
    clear() { grants.clear(); },
    get size() { prune(); return grants.size; },
  };
}
