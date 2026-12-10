import { openDatabaseAsync } from 'expo-sqlite';
import { createGatedDatabase } from './gated-database';
import type { SqlDatabase } from './sql';

/**
 * Default Expo database directory is application-private; backup exclusion is enforced by the native plugin. One native connection, gated:
 * see `gated-database.ts` for why `exclusive` is `BEGIN IMMEDIATE` on it and never `withExclusiveTransactionAsync`.
 */
export async function openMobileDatabase(): Promise<SqlDatabase> {
  return createGatedDatabase(await openDatabaseAsync('dude-devtools-mobile.db'));
}
