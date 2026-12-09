import { resolveInRoot } from '../fs-paths';
import { MIRROR_ABSOLUTE_PATH_MAX, mirrorParents, mirrorPathRefusal } from './mirror-paths';
import type { MirrorFs, MirrorGrant } from './mirror-ports';

/**
 * The containment checks every file access of the mirror goes through (outgoing since Milestone 919, incoming since 920). Pure over the `MirrorFs` port: a relative path must pass `mirrorPathRefusal`,
 * is turned into an absolute path only by `resolveInRoot` (rejects `..`, drive-relative and absolute input) and every directory on the way that exists must be a real directory (a link or junction,
 * which could lead out of the folder, refuses the access).
 */
export type MirrorRefusalReason = 'path-refused' | 'link-in-path' | 'folder-unavailable' | 'write-failed' | 'too-large' | 'invalid';
export class MirrorRefusal extends Error {
  constructor(readonly reason: MirrorRefusalReason) { super(reason); this.name = 'MirrorRefusal'; }
}

export function createMirrorGuards(fs: Pick<MirrorFs, 'lstat'>) {
  function absOf(grant: MirrorGrant, rel: string, allowStateDir = false): string {
    if (mirrorPathRefusal(rel, { allowStateDir }) !== null) throw new MirrorRefusal('path-refused');
    const absolute = resolveInRoot(grant.root, rel);
    if (absolute === null || absolute.length > MIRROR_ABSOLUTE_PATH_MAX) throw new MirrorRefusal('path-refused');
    return absolute;
  }

  async function rootCheck(grant: MirrorGrant): Promise<void> {
    const stat = await fs.lstat(grant.root);
    if (stat === null) throw new MirrorRefusal('folder-unavailable');
    if (stat.kind !== 'dir') throw new MirrorRefusal('link-in-path');
  }

  /** Every directory on the way to `rel` that exists must be a real directory. */
  async function chainCheck(grant: MirrorGrant, rel: string, allowStateDir = false): Promise<void> {
    for (const parent of mirrorParents(rel)) {
      const stat = await fs.lstat(absOf(grant, parent, allowStateDir));
      if (stat === null) continue;
      if (stat.kind !== 'dir') throw new MirrorRefusal('link-in-path');
    }
  }

  return { absOf, rootCheck, chainCheck };
}
