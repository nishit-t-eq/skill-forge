import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url().default('mysql://skillforge:skillforge@127.0.0.1:3306/skillforge'),
  DB_POOL_SIZE: z.coerce.number().int().positive().default(10),
  REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
  REDIS_KEY_PREFIX: z.string().default('sf:'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  APP_BASE_URL: z.string().url().default('http://localhost:5173'),
  COOKIE_SECURE: bool,
  AUTH_DEV_LOGIN: bool,
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().url().optional(),
  GOOGLE_HOSTED_DOMAIN: z.string().optional(),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(20),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type AppConfig = z.infer<typeof schema> & {
  googleEnabled: boolean;
  cookieSecure: boolean;
};

export const CONFIG = Symbol('CONFIG');

/** Parses and validates environment variables. Throws on invalid or unsafe configuration. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // Empty values (e.g. `GOOGLE_CLIENT_ID=` in .env) count as unset.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production' && c.AUTH_DEV_LOGIN) {
    throw new Error('AUTH_DEV_LOGIN must not be enabled when NODE_ENV=production');
  }
  const googleEnabled = Boolean(c.GOOGLE_CLIENT_ID && c.GOOGLE_CLIENT_SECRET && c.GOOGLE_REDIRECT_URI);
  const cookieSecure = cleaned.COOKIE_SECURE === undefined ? c.NODE_ENV === 'production' : c.COOKIE_SECURE;
  return { ...c, googleEnabled, cookieSecure };
}
