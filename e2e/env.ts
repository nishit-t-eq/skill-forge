import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

/**
 * Settings for the browser tests. The API runs on its own port against its own database
 * (`skillforge_e2e` by default), so the tests never touch the development or unit-test data.
 */
export const API_PORT = Number(process.env.E2E_API_PORT ?? 3100);
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 4173);
export const WEB_URL = `http://localhost:${WEB_PORT}`;
export const API_URL = `http://localhost:${API_PORT}`;

export const ROOT = resolve(__dirname, '..');
export const FILE_STORAGE_DIR = resolve(__dirname, '.data/files');

/**
 * The moment the browser tests run at: inside the demo week (Dec 14–18, 2026), so "overdue", "due soon"
 * and "today" give the same results on any real date. The API gets it as SKILLFORGE_FIXED_NOW (honoured
 * only with NODE_ENV test or development) and every page gets it through Playwright's clock.
 */
export const FIXED_NOW = '2026-12-16T10:00:00Z';

/** Environment for the API process and for the migrate and seed commands. */
export function apiEnv(): Record<string, string> {
  return {
    NODE_ENV: 'test',
    SKILLFORGE_FIXED_NOW: FIXED_NOW,
    PORT: String(API_PORT),
    HOST: '127.0.0.1',
    DATABASE_URL: process.env.E2E_DATABASE_URL ?? 'mysql://skillforge:skillforge@127.0.0.1:3306/skillforge_e2e?allowPublicKeyRetrieval=true',
    REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://127.0.0.1:6379/2',
    REDIS_KEY_PREFIX: 'sf-e2e:',
    // A new random value each run: nothing outlives the test run.
    JWT_SECRET: randomBytes(48).toString('base64'),
    APP_BASE_URL: WEB_URL,
    AUTH_DEV_LOGIN: 'true',
    AUTH_PASSWORD_LOGIN: 'true',
    // Every test signs in, several times; the normal limit of 20 a minute is for people.
    AUTH_RATE_LIMIT_PER_MINUTE: '1000',
    FILE_STORAGE_DIR,
    STORAGE_MIN_FREE_MB: '0',
    LOG_LEVEL: process.env.E2E_API_LOG_LEVEL ?? 'warn',
  };
}
