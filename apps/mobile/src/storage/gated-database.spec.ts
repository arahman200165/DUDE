import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createGatedDatabase, type SqliteHandle } from './gated-database';
import type { SqlValue } from './sql';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** expo-sqlite stand-in over Node's SQLite: every call yields to the event loop (as a native call does) and is logged, and one flag counts overlapping calls. */
class FakeHandle implements SqliteHandle {
  readonly db = new DatabaseSync(':memory:');
  readonly log: string[] = [];
  active = 0;
  maxActive = 0;
  closed = false;
  failOn: string | null = null;
  failOnce = true;
  private async call<T>(label: string, work: () => T): Promise<T> {
    this.log.push(label);
    this.active++; this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await tick();
      if (this.failOn !== null && label.includes(this.failOn)) { if (this.failOnce) this.failOn = null; throw new Error(`injected failure on ${label}`); }
      const result = work();
      await tick();
      return result;
    } finally { this.active--; }
  }
  execAsync(sql: string): Promise<void> { return this.call(sql, () => { this.db.exec(sql); }); }
  runAsync(sql: string, params: SqlValue[]): Promise<unknown> { return this.call(sql, () => this.db.prepare(sql).run(...params)); }
  getAllAsync<T>(sql: string, params: SqlValue[]): Promise<T[]> { return this.call(sql, () => this.db.prepare(sql).all(...params) as T[]); }
  getFirstAsync<T>(sql: string, params: SqlValue[]): Promise<T | null> { return this.call(sql, () => (this.db.prepare(sql).get(...params) as T | undefined) ?? null); }
  closeAsync(): Promise<void> { return this.call('close', () => { this.closed = true; this.db.close(); }); }
}

function fixture() {
  const handle = new FakeHandle();
  handle.db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
  return { handle, db: createGatedDatabase(handle) };
}
const rows = (handle: FakeHandle) => handle.db.prepare('SELECT id, v FROM t ORDER BY id').all();

describe('createGatedDatabase.exclusive', () => {
  it('runs BEGIN IMMEDIATE, the work, then COMMIT, and returns the result', async () => {
    const { handle, db } = fixture();
    const result = await db.exclusive(async tx => {
      await tx.run('INSERT INTO t(v) VALUES(?)', 'a');
      return tx.first<{ v: string }>('SELECT v FROM t');
    });
    expect(result).toEqual({ v: 'a' });
    expect(rows(handle)).toEqual([{ id: 1, v: 'a' }]);
    expect(handle.log[0]).toBe('BEGIN IMMEDIATE');
    expect(handle.log.at(-1)).toBe('COMMIT');
    expect(handle.log.filter(l => l === 'BEGIN IMMEDIATE')).toHaveLength(1);
    expect(handle.db.isTransaction).toBe(false);
  });

  it('rolls back everything and rethrows the same error when the work throws', async () => {
    const { handle, db } = fixture();
    const boom = new Error('boom');
    await expect(db.exclusive(async tx => { await tx.run('INSERT INTO t(v) VALUES(?)', 'a'); throw boom; })).rejects.toBe(boom);
    expect(rows(handle)).toEqual([]);
    expect(handle.log.at(-1)).toBe('ROLLBACK');
    expect(handle.log).not.toContain('COMMIT');
    expect(handle.db.isTransaction).toBe(false);
    await expect(db.exclusive(async tx => { await tx.run('INSERT INTO t(v) VALUES(?)', 'b'); })).resolves.toBeUndefined(); // the gate and the connection are healthy afterwards
    expect(rows(handle)).toEqual([{ id: 1, v: 'b' }]);
  });

  it('rolls back when a statement inside fails (a constraint) and propagates the database error', async () => {
    const { handle, db } = fixture();
    await expect(db.exclusive(async tx => {
      await tx.run('INSERT INTO t(v) VALUES(?)', 'a');
      await tx.run('INSERT INTO t(v) VALUES(?)', null);
    })).rejects.toThrow(/NOT NULL/);
    expect(rows(handle)).toEqual([]);
  });

  it('does not run the work or a rollback when BEGIN fails', async () => {
    const { handle, db } = fixture();
    handle.failOn = 'BEGIN IMMEDIATE';
    let ran = false;
    await expect(db.exclusive(async () => { ran = true; })).rejects.toThrow(/BEGIN IMMEDIATE/);
    expect(ran).toBe(false);
    expect(handle.log).not.toContain('ROLLBACK');
    await expect(db.exclusive(async () => 'ok')).resolves.toBe('ok');
  });

  it('rolls back a failed COMMIT and reports the commit error', async () => {
    const { handle, db } = fixture();
    handle.failOn = 'COMMIT';
    await expect(db.exclusive(async tx => { await tx.run('INSERT INTO t(v) VALUES(?)', 'a'); })).rejects.toThrow(/COMMIT/);
    expect(rows(handle)).toEqual([]);
    expect(handle.log.at(-1)).toBe('ROLLBACK');
    expect(handle.db.isTransaction).toBe(false);
  });

  it('recovers when the ROLLBACK itself failed: the next exclusive clears the open transaction first', async () => {
    const { handle, db } = fixture();
    const original = handle.execAsync.bind(handle);
    let failRollback = true;
    handle.execAsync = async (sql: string) => {
      if (sql === 'ROLLBACK' && failRollback) { failRollback = false; handle.log.push('ROLLBACK(failed)'); throw new Error('rollback failed'); }
      return original(sql);
    };
    await expect(db.exclusive(async tx => { await tx.run('INSERT INTO t(v) VALUES(?)', 'a'); throw new Error('boom'); })).rejects.toThrow('boom');
    expect(handle.db.isTransaction).toBe(true); // the connection is still inside the abandoned transaction
    await db.exclusive(async tx => { await tx.run('INSERT INTO t(v) VALUES(?)', 'b'); });
    expect(rows(handle)).toEqual([{ id: 1, v: 'b' }]);
    expect(handle.db.isTransaction).toBe(false);
  });

  it('serializes: transactions and plain statements never overlap and run in submission order, so nothing reads an open transaction', async () => {
    const { handle, db } = fixture();
    const seen: Array<unknown> = [];
    const first = db.exclusive(async tx => { await tx.run('INSERT INTO t(v) VALUES(?)', 'a'); await tick(); await tx.run('INSERT INTO t(v) VALUES(?)', 'b'); });
    const read = db.all<{ v: string }>('SELECT v FROM t ORDER BY id').then(r => { seen.push(r.map(x => x.v)); });
    const second = db.exclusive(async tx => { await tx.run('INSERT INTO t(v) VALUES(?)', 'c'); throw new Error('later failure'); }).catch(() => undefined);
    const readAfter = db.all<{ v: string }>('SELECT v FROM t ORDER BY id').then(r => { seen.push(r.map(x => x.v)); });
    await Promise.all([first, read, second, readAfter]);
    expect(handle.maxActive).toBe(1);
    expect(seen).toEqual([['a', 'b'], ['a', 'b']]); // the second transaction rolled back, and neither read saw a half-finished one
    const begin = handle.log.indexOf('BEGIN IMMEDIATE');
    const commit = handle.log.indexOf('COMMIT');
    const firstRead = handle.log.indexOf('SELECT v FROM t ORDER BY id');
    expect(begin).toBe(0);
    expect(firstRead).toBeGreaterThan(commit);
  });

  it('refuses a transaction handle kept past its transaction instead of running the statement outside it', async () => {
    const { handle, db } = fixture();
    let kept!: Parameters<Parameters<typeof db.exclusive>[0]>[0];
    await db.exclusive(async tx => { kept = tx; await tx.run('INSERT INTO t(v) VALUES(?)', 'a'); });
    await expect(kept.run('INSERT INTO t(v) VALUES(?)', 'late')).rejects.toThrow(/finished/);
    await expect(kept.all('SELECT * FROM t')).rejects.toThrow(/finished/);
    expect(rows(handle)).toEqual([{ id: 1, v: 'a' }]);
  });

  it('close waits for queued transactions and then refuses new work, never closing under a statement', async () => {
    const { handle, db } = fixture();
    const pending = db.exclusive(async tx => { await tx.run('INSERT INTO t(v) VALUES(?)', 'a'); await tick(); });
    const reading = db.all('SELECT * FROM t');
    const closing = db.close();
    await expect(db.exclusive(async () => 1)).rejects.toThrow('closed');
    await expect(db.all('SELECT 1')).rejects.toThrow('closed');
    await Promise.all([pending, reading, closing]);
    expect(handle.closed).toBe(true);
    expect(handle.maxActive).toBe(1);
    expect(handle.log.at(-1)).toBe('close');
  });
});

describe('the production opener', () => {
  it('never uses expo-sqlite\'s second-connection transaction API', () => {
    for (const file of ['expo-sql.ts', 'gated-database.ts']) {
      const source = readFileSync(path.join(__dirname, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(source, file).not.toMatch(/withExclusiveTransactionAsync|withTransactionAsync/);
    }
  });
});
