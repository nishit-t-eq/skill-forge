import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Redis from 'ioredis';
import { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet, type JWK } from 'jose';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { sql } from 'kysely';
import request from 'supertest';
import { createApp } from '../app';
import { loadConfig, type AppConfig } from '../config/config';
import { createDatabase, type DB } from '../db/database';
import { runMigrations } from '../db/migrate';
import { newId } from '../db/ids';
import { addDays } from '@skillforge/shared';
import { DEMO_DOMAIN, seedDemo } from '../seed/demo-seed';

export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/1';
const TEST_REDIS_PREFIX = 'sftest:';

/**
 * Clears per-minute rate-limit windows, upload counters and access-token revocation markers, so one test
 * file's uploads, sign-ins and role changes do not count against the next file run in the same minute.
 */
async function resetRedisCounters(): Promise<void> {
  await deleteRedisKeys([`${TEST_REDIS_PREFIX}rl:*`, `${TEST_REDIS_PREFIX}signin-unknown:*`, `${TEST_REDIS_PREFIX}uploads:*`, `${TEST_REDIS_PREFIX}authrev:*`, `${TEST_REDIS_PREFIX}rtnb:*`]);
}

/**
 * Forgets every access-token revocation marker (`authrev:*`), as if they had expired: lets a test use a
 * token issued before a role change, to check the rules that hold even then.
 */
export async function forgetAccessRevocations(): Promise<void> {
  await deleteRedisKeys([`${TEST_REDIS_PREFIX}authrev:*`]);
}

async function deleteRedisKeys(patterns: string[]): Promise<void> {
  const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 2 });
  try {
    for (const pattern of patterns) {
      const keys = await redis.keys(pattern);
      if (keys.length > 0) await redis.del(...keys);
    }
  } finally {
    redis.disconnect();
  }
}

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'mysql://skillforge:skillforge@127.0.0.1:3306/skillforge_test';
export const GOOGLE_CLIENT = 'test-client.apps.googleusercontent.com';

/** Uploaded files in tests go to a throw-away folder per test run. */
export const TEST_FILE_DIR = join(tmpdir(), `sf-test-files-${process.pid}`);

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DB_URL,
    REDIS_URL: TEST_REDIS_URL,
    REDIS_KEY_PREFIX: TEST_REDIS_PREFIX,
    JWT_SECRET: 'test-secret-that-is-long-enough-for-hs256-signing',
    APP_BASE_URL: 'http://localhost:5173',
    AUTH_DEV_LOGIN: 'true',
    AUTH_RATE_LIMIT_PER_MINUTE: '1000',
    REFRESH_RATE_LIMIT_PER_MINUTE: '1000',
    GOOGLE_CLIENT_ID: GOOGLE_CLIENT,
    GOOGLE_CLIENT_SECRET: 'test-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:3000/api/v1/auth/google/callback',
    FILE_STORAGE_DIR: TEST_FILE_DIR,
    // A small floor, so tests do not depend on how full the machine's disk is.
    STORAGE_MIN_FREE_MB: '16',
    ...overrides,
  });
}

/** Drops every table, re-applies migrations and loads demo data. */
export async function resetDatabase(): Promise<{ db: DB; users: Record<string, string>; tenantId: string }> {
  const db = createDatabase(TEST_DB_URL, 4);
  const tables = await sql<{ name: string }>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'`.execute(db);
  await db.connection().execute(async (conn) => {
    await sql`SET FOREIGN_KEY_CHECKS = 0`.execute(conn);
    for (const t of tables.rows) await sql`DROP TABLE ${sql.table(t.name)}`.execute(conn);
    await sql`SET FOREIGN_KEY_CHECKS = 1`.execute(conn);
  });
  await runMigrations(TEST_DB_URL);
  await resetRedisCounters();
  const seeded = await seedDemo(db);
  return { db, ...seeded };
}

export async function bootApp(config = testConfig(), options: { logSink?: (line: string) => void } = {}): Promise<NestExpressApplication> {
  const app = await createApp(config, options);
  await app.init();
  return app;
}

export async function login(app: NestExpressApplication, localPart: string) {
  const res = await request(app.getHttpServer())
    .post('/api/v1/auth/dev-login')
    .send({ email: `${localPart}@${DEMO_DOMAIN}` })
    .expect(200);
  const cookie = (res.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) => c.startsWith('sf_rt='));
  return { token: res.body.accessToken as string, cookie: cookie?.split(';')[0] ?? '', body: res.body };
}

/** A local RSA key that stands in for Google's signing keys in tests. */
export async function fakeGoogleKeys() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'test-kid', alg: 'RS256', use: 'sig' };
  const jwks = createLocalJWKSet({ keys: [jwk] });
  const sign = (claims: Record<string, unknown>) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid' })
      .setIssuer('https://accounts.google.com')
      .setAudience(GOOGLE_CLIENT)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  return { jwks, sign };
}

/**
 * Books an employee on projects for every weekday of the effort-scheduling window (26 weeks), so they
 * have no bench time at all. Returns a function that removes those rows again.
 */
export async function fillWithProjects(db: DB, userId: string, from: string, weeks = 26): Promise<() => Promise<void>> {
  const user = await db.selectFrom('users').select('tenant_id').where('id', '=', userId).executeTakeFirstOrThrow();
  const rows = [];
  for (let i = 0; i < weeks * 7; i++) {
    const date = addDays(from, i);
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    rows.push({ id: newId(), tenant_id: user.tenant_id, user_id: userId, allocation_date: date, project_name: 'Test fill', hours: 12, source: 'MANUAL' as const });
  }
  await db.insertInto('resource_allocations').values(rows).execute();
  return async () => {
    await db.deleteFrom('resource_allocations').where('user_id', '=', userId).where('project_name', '=', 'Test fill').execute();
  };
}
