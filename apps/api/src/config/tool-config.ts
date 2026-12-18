import { DEV_CERT_SIGNING_SECRET } from './config';

/** Minimal configuration for command-line tools (migrate, seed) that do not need auth secrets. */
export function loadConfigForTools(env: NodeJS.ProcessEnv = process.env) {
  return {
    DATABASE_URL: env.DATABASE_URL ?? 'mysql://skillforge:skillforge@127.0.0.1:3306/skillforge',
    NODE_ENV: env.NODE_ENV ?? 'development',
    FILE_STORAGE_DIR: env.FILE_STORAGE_DIR ?? '/var/lib/skillforge/files',
    // The demo seed signs its certificates like the API does (ADR-018).
    CERT_SIGNING_SECRET: env.CERT_SIGNING_SECRET || DEV_CERT_SIGNING_SECRET,
    APP_BASE_URL: (env.APP_BASE_URL || (env.SERVER_NAME ? `https://${env.SERVER_NAME}` : 'http://localhost:5173')).replace(/\/+$/, ''),
  };
}
