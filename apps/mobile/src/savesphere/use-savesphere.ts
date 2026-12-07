import { useCallback, useEffect, useRef, useState } from 'react';
import { useWorkbench } from '../state/workbench-provider';
import { isReplicating } from './replica-settings';
import type { SaveSphereRuntime, SaveSphereSnapshot } from './runtime';

/**
 * How a screen reaches SaveSphere (32-SS2, Milestone 880; Milestone 881 builds on this): `runtime.replica` for reads, `runtime.engine()` for attachment fetches and the
 * sync status, `runtime.files` for a stored attachment's URI. `snapshot` is the runtime's state (category, replica rows, usage, save summary, last run), reloaded whenever
 * the replica, the category or the binding changes; it is null until the first read and always null in the memory facade (`runtime` is null there too).
 */
export interface UseSaveSphere {
  readonly runtime: SaveSphereRuntime | null;
  readonly snapshot: SaveSphereSnapshot | null;
  /** Incremented on every change; a screen puts it in an effect's dependencies to reload its own reads. */
  readonly revision: number;
  /** The destination is offered: the category is on and the owner confirmed the first sync. */
  readonly visible: boolean;
  readonly refresh: () => void;
}

export function useSaveSphere(): UseSaveSphere {
  const runtime = useWorkbench().saveSphere ?? null;
  const [snapshot, setSnapshot] = useState<SaveSphereSnapshot | null>(null);
  const [revision, setRevision] = useState(0);
  const flight = useRef(0);
  const refresh = useCallback(() => {
    if (runtime === null) return;
    const mine = ++flight.current;
    void runtime.snapshot().then(value => {
      if (mine !== flight.current) return;
      setSnapshot(value);
      setRevision(current => current + 1);
    }).catch(() => undefined);
  }, [runtime]);
  useEffect(() => {
    if (runtime === null) { setSnapshot(null); return undefined; }
    refresh();
    const stop = runtime.subscribe(refresh);
    return () => { flight.current++; stop(); };
  }, [runtime, refresh]);
  return { runtime, snapshot, revision, visible: snapshot !== null && isReplicating(snapshot), refresh };
}
