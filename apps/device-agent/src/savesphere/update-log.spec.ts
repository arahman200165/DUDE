import { describe, expect, it } from 'vitest';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES } from './ceilings.js';
import { ackPending, append, compact, emptyLog, lastSeq, materialize, pendingBatch, pull, queuePending } from './update-log.js';
import type { UpdateLog } from './update-log.js';

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);

function must(result: { ok: boolean; log: UpdateLog }): UpdateLog {
  expect(result.ok).toBe(true);
  return result.log;
}

describe('update log', () => {
  it('appends Hub-numbered updates in order, ignores repeats and refuses gaps', () => {
    let log = emptyLog('d1');
    log = must(append(log, 1, bytes(1)));
    log = must(append(log, 2, bytes(2)));
    const repeat = append(log, 2, bytes(9));
    expect(repeat).toMatchObject({ ok: true, duplicate: true });
    expect(repeat.log).toBe(log);
    expect(append(log, 4, bytes(4))).toMatchObject({ ok: false, reason: 'gap' });
    expect(lastSeq(log)).toBe(2);
  });

  it('pulls entries after a sequence', () => {
    let log = emptyLog('d1');
    for (const s of [1, 2, 3]) log = must(append(log, s, bytes(s)));
    expect(pull(log, 1).entries.map((e) => e.seq)).toEqual([2, 3]);
    expect(pull(log, 3).entries).toEqual([]);
    expect(pull(log, 0).snapshot).toBeNull();
  });

  it('compacts up to a sequence and then serves older readers the snapshot', () => {
    let log = emptyLog('d1');
    for (const s of [1, 2, 3, 4]) log = must(append(log, s, bytes(s)));
    log = must(compact(log, bytes(200), 3));
    expect(log.baseSeq).toBe(3);
    expect(log.entries.map((e) => e.seq)).toEqual([4]);
    expect(pull(log, 1)).toMatchObject({ snapshot: { seq: 3 }, entries: [{ seq: 4 }] });
    expect(pull(log, 3).snapshot).toBeNull();
    expect(compact(log, bytes(1), 2)).toMatchObject({ ok: false, reason: 'stale-snapshot' });
  });

  it('rebases a replica that was far behind onto a snapshot beyond its log', () => {
    let log = must(append(emptyLog('d1'), 1, bytes(1)));
    log = must(compact(log, bytes(50), 40));
    expect(log).toMatchObject({ baseSeq: 40, entries: [] });
    expect(must(append(log, 41, bytes(41))).entries.map((e) => e.seq)).toEqual([41]);
    expect(append(log, 42, bytes(42))).toMatchObject({ ok: false, reason: 'gap' });
  });

  it('keeps a local outbox of pending updates and batches it under the push limit', () => {
    let log = emptyLog('d1');
    log = must(queuePending(log, 'a', new Uint8Array(200 * 1024)));
    log = must(queuePending(log, 'b', new Uint8Array(200 * 1024)));
    log = must(queuePending(log, 'c', new Uint8Array(200 * 1024)));
    expect(must(queuePending(log, 'a', bytes(1)))).toBe(log);
    expect(pendingBatch(log).map((p) => p.opId)).toEqual(['a', 'b']);
    expect(pendingBatch(log, 10).map((p) => p.opId)).toEqual(['a']);
    log = must(ackPending(log, ['a', 'b']));
    expect(log.pending.map((p) => p.opId)).toEqual(['c']);
    expect(ackPending(log, ['zzz'])).toMatchObject({ ok: false, reason: 'unknown-op' });
  });

  it('enforces the update and state ceilings', () => {
    const log = emptyLog('d1');
    expect(append(log, 1, new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1))).toMatchObject({ ok: false, reason: 'update-too-large' });
    expect(queuePending(log, 'a', new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1))).toMatchObject({ ok: false, reason: 'update-too-large' });
    expect(append(log, 1, new Uint8Array(DOC_UPDATE_CEILING_BYTES))).toMatchObject({ ok: true });
    expect(compact(log, new Uint8Array(DOC_STATE_CEILING_BYTES + 1), 1)).toMatchObject({ ok: false, reason: 'doc-too-large' });
    expect(compact(log, new Uint8Array(DOC_STATE_CEILING_BYTES), 1)).toMatchObject({ ok: true });
  });

  it('materializes snapshot, numbered log, then pending, and never mutates its input', () => {
    let log = emptyLog('d1');
    log = must(append(log, 1, bytes(1)));
    log = must(compact(log, bytes(100), 1));
    log = must(append(log, 2, bytes(2)));
    const before = log;
    log = must(queuePending(log, 'p', bytes(9)));
    expect(materialize(log).map((b) => b[0])).toEqual([100, 2, 9]);
    expect(before.pending).toEqual([]);
  });
});
