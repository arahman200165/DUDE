import { computed, signal } from '@angular/core';
import { vi } from 'vitest';
import type { CaptureQueueControl, CaptureQueueEntry, QueuedCaptureContent } from '../savesphere-capture-queue';

/** A `CaptureQueueControl` for specs of the sign-out flow: a signal queue with spies on every action. */
export function fakeCaptureQueueControl(initial: readonly CaptureQueueEntry[] = [], contents: readonly QueuedCaptureContent[] = []) {
  const entries = signal<readonly CaptureQueueEntry[]>(initial);
  const ownerConflict = signal(false);
  const calls: string[] = [];
  const control = {
    entries: entries.asReadonly(),
    count: computed(() => entries().length),
    ownerBinding: signal<string | null>(null).asReadonly(),
    needsSignIn: signal(false).asReadonly(),
    ownerConflict: ownerConflict.asReadonly(),
    refresh: vi.fn(async () => { calls.push('refresh'); }),
    readAll: vi.fn(async () => contents),
    wipe: vi.fn(async () => { calls.push('wipe'); entries.set([]); ownerConflict.set(false); }),
    resumeAfterOwnerChange: vi.fn(async () => { calls.push('resume'); }),
  };
  return { control: control satisfies CaptureQueueControl, entries, ownerConflict, calls };
}

export const queueEntry = (key: string, state: CaptureQueueEntry['state'] = 'locally-saved'): CaptureQueueEntry => ({
  key, label: `capture ${key}`, kind: 'Text', state, capturedAt: '2026-12-08T10:00:00.000Z', attempts: 0, reason: null,
});
