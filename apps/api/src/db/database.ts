import { Kysely, MysqlDialect } from 'kysely';
import { createPool, type PoolOptions } from 'mysql2';
import type { Database } from './types';

export const DB = Symbol('DB');
export type DB = Kysely<Database>;

export function mysqlOptions(databaseUrl: string, extra: Partial<PoolOptions> = {}): PoolOptions {
  const url = new URL(databaseUrl);
  // `?ssl=true` verifies the server certificate. `?allowPublicKeyRetrieval=true` is only for a
  // private network between containers (MySQL 8 caching_sha2_password without TLS).
  const tls = url.searchParams.get('ssl') === 'true';
  const allowKeyRetrieval = url.searchParams.get('allowPublicKeyRetrieval') === 'true';
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 3306,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.replace(/^\//, ''),
    timezone: 'Z',
    dateStrings: ['DATE'],
    decimalNumbers: true,
    charset: 'utf8mb4_0900_ai_ci',
    ...(tls ? { ssl: { rejectUnauthorized: true } } : {}),
    ...(allowKeyRetrieval ? { allowPublicKeyRetrieval: true } : {}),
    ...extra,
  };
}

export function createDatabase(databaseUrl: string, poolSize = 10): Kysely<Database> {
  const pool = createPool(mysqlOptions(databaseUrl, { connectionLimit: poolSize }));
  // Every session runs in UTC so DATETIME(3) defaults use server UTC time.
  pool.on('connection', (conn) => {
    conn.query("SET time_zone = '+00:00'");
  });
  return new Kysely<Database>({ dialect: new MysqlDialect({ pool }) });
}
