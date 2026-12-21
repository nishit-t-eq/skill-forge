import { sql } from 'kysely';
import type { DB } from '../db/database';

/**
 * Runs `fn` while holding a MySQL named lock, so only one worker process does it at a time.
 * Returns null without running `fn` when another process holds the lock.
 */
export async function withNamedLock<T>(db: DB, name: string, fn: () => Promise<T>): Promise<T | null> {
  return db.connection().execute(async (conn) => {
    const got = await sql<{ ok: number | null }>`SELECT GET_LOCK(${name}, 0) AS ok`.execute(conn);
    if (Number(got.rows[0]?.ok) !== 1) return null;
    try {
      return await fn();
    } finally {
      await sql`SELECT RELEASE_LOCK(${name})`.execute(conn);
    }
  });
}
