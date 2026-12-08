import { SerialGate } from './serial-gate';
import type { SqlConnection, SqlDatabase, SqlValue } from './sql';

/** The part of expo-sqlite's `SQLiteDatabase` the app uses (kept narrow so a specification can stand a Node SQLite in for the native module). */
export interface SqliteHandle {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params: SqlValue[]): Promise<unknown>;
  getAllAsync<T>(sql: string, params: SqlValue[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, params: SqlValue[]): Promise<T | null>;
  closeAsync(): Promise<void>;
}

/**
 * Every statement on the shared connection goes through the gate (see SerialGate for the native evidence). A transaction handle is
 * only ever used inside its own gated `exclusive` call, so its statements are already serialized.
 */
function connection(db: SqliteHandle, gate?: SerialGate, live?: () => boolean): SqlConnection {
  const gated = <T>(work: () => Promise<T>): Promise<T> => {
    if (live !== undefined && !live()) return Promise.reject(new Error('The transaction has finished; its handle cannot be used any more.'));
    return gate ? gate.run(work) : work();
  };
  return {
    exec: sql => gated(() => db.execAsync(sql)),
    run: (sql, ...values: SqlValue[]) => gated(async () => { await db.runAsync(sql, values); }),
    all: <T>(sql: string, ...values: SqlValue[]) => gated(() => db.getAllAsync<T>(sql, values)),
    first: <T>(sql: string, ...values: SqlValue[]) => gated(() => db.getFirstAsync<T>(sql, values)),
  };
}

/**
 * The production `SqlDatabase` over ONE native connection.
 *
 * `exclusive` is `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` on that connection, inside one gate slot. It must never use expo-sqlite's
 * `withExclusiveTransactionAsync`: that opens a SECOND native connection and closes it with `closeAsync` outside the gate, and in expo-sqlite
 * 57.0.3 that close finalizes statements without waiting for them, which aborted the app about 0.4 s after JS start on API 35 and 36 x86_64
 * (`Scudo ERROR: invalid chunk state` in `libexpo-sqlite`, Milestone 890 spike, fixed at Milestone 898). With one connection every statement,
 * every transaction and the close are serialized by the one gate, and WAL readers have nobody to run beside anyway.
 *
 * Rules for the work function: use only the handle it is given (a call on the outer database from inside `work` waits for the gate that
 * `work` itself holds and never returns), and do not keep the handle after `work` settles (it then rejects instead of running a statement outside
 * the transaction). `work` may throw: the transaction is rolled back and the same error is rethrown. A failed COMMIT (for example SQLITE_BUSY)
 * is rolled back too; if the ROLLBACK itself fails the connection may still be inside the transaction, so the next `exclusive` rolls it back
 * first rather than failing every later BEGIN.
 */
export function createGatedDatabase(db: SqliteHandle): SqlDatabase {
  const gate = new SerialGate();
  let rollbackFailed = false;
  return {
    ...connection(db, gate),
    exclusive: <T>(work: (tx: SqlConnection) => Promise<T>) => gate.run(async () => {
      if (rollbackFailed) {
        // The previous ROLLBACK failed; "no transaction is active" is the healthy answer here.
        try { await db.execAsync('ROLLBACK'); } catch { /* not in a transaction */ }
        rollbackFailed = false;
      }
      await db.execAsync('BEGIN IMMEDIATE');
      let open = true;
      try {
        const result = await work(connection(db, undefined, () => open));
        open = false;
        await db.execAsync('COMMIT');
        return result;
      } catch (error) {
        open = false;
        try { await db.execAsync('ROLLBACK'); } catch { rollbackFailed = true; }
        throw error;
      }
    }),
    close: () => gate.close(() => db.closeAsync()),
  };
}
