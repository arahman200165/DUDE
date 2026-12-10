import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentHubStatus, AgentSyncPhase, AgentSyncStatus } from '@dude-devtools/contracts';
import { FakeHub } from './replica-fixtures.js';
import { createReplicaRuntime } from './replica-runtime.js';
import type { ReplicaManagerPort, ReplicaRuntime, ReplicaRuntimeDeps, ReplicaSyncPort } from './replica-runtime.js';

/** Fakes for the replica runtime specs (the Hub connection manager and the 31D sync runtime, reduced to the slice the runtime uses). Only specs import this. */

const dirs: string[] = [];
export function replicaTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dude-replica-runtime-'));
  dirs.push(dir);
  return dir;
}
const runtimes: ReplicaRuntime[] = [];
/** Stops every runtime (closing its database: Windows will not delete an open file) and removes the temp directories. */
export async function cleanupReplicaDirs(): Promise<void> {
  for (const runtime of runtimes.splice(0)) runtime.stop();
  await new Promise((resolve) => setTimeout(resolve, 25));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

export class FakeManager implements ReplicaManagerPort {
  state: AgentHubStatus['state'] = 'online';
  private readonly listeners = new Set<(status: AgentHubStatus) => void>();
  private readonly nudges = new Set<(revision: number) => void>();
  status(): AgentHubStatus { return { state: this.state, lastError: null, lastContactAt: null, ownerSignedIn: false, enrollment: null } as unknown as AgentHubStatus; }
  onChange(listener: (status: AgentHubStatus) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  onChangesAvailable(listener: (revision: number) => void): () => void { this.nudges.add(listener); return () => { this.nudges.delete(listener); }; }
  deviceCall(): never { throw new Error('the specs inject a Hub port; the manager is never called'); }
  set(state: AgentHubStatus['state']): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener(this.status());
  }
  nudge(): void { for (const listener of [...this.nudges]) listener(1); }
}

export class FakeSync implements ReplicaSyncPort {
  categories: Record<string, boolean> = { savesphere: true };
  phase: AgentSyncPhase = 'idle';
  syncNowCalls = 0;
  private readonly listeners = new Set<(status: AgentSyncStatus) => void>();
  status(): AgentSyncStatus {
    return { phase: this.phase, lastSyncAt: null, cursor: 0, headRevision: null, pending: 0, held: 0, quarantined: 0, stranded: 0, conflicts: 0, categories: this.categories as AgentSyncStatus['categories'], lastError: null };
  }
  onStatus(listener: (status: AgentSyncStatus) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  setCategories(flags: Partial<Record<string, boolean>>): AgentSyncStatus {
    Object.assign(this.categories, flags);
    this.emit();
    return this.status();
  }
  async syncNow(): Promise<AgentSyncStatus> { this.syncNowCalls++; return this.status(); }
  setPhase(phase: AgentSyncPhase): void { this.phase = phase; this.emit(); }
  emit(): void { for (const listener of [...this.listeners]) listener(this.status()); }
}

export interface RuntimeRig {
  dir: string;
  hub: FakeHub;
  manager: FakeManager;
  sync: FakeSync;
  runtime: ReplicaRuntime;
}

/** A runtime over a real temp directory, the in-memory fake Hub and instant timers (no debounce, no poll). */
export function makeRuntimeRig(overrides: Partial<ReplicaRuntimeDeps> = {}, setup?: (rig: Pick<RuntimeRig, 'hub' | 'manager' | 'sync'>) => void): RuntimeRig {
  const dir = overrides.dir ?? replicaTempDir();
  const hub = new FakeHub();
  const manager = new FakeManager();
  const sync = new FakeSync();
  setup?.({ hub, manager, sync });
  let n = 0;
  const runtime = createReplicaRuntime({
    dir, manager, sync, hub, newId: () => `rt-${String(++n).padStart(4, '0')}`, intervals: { debounceMs: 0, pollMs: 3_600_000, changeMs: 0 },
    limits: { feedPageSize: 100 }, ...overrides,
  });
  runtimes.push(runtime);
  return { dir, hub, manager, sync, runtime };
}
