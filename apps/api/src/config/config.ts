import { isIP } from 'node:net';
import { z } from 'zod';
import { clock } from '../common/clock';

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const HOST_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** An IP address or an IP range (address/bits). */
function isAddressOrRange(entry: string): boolean {
  const [addr, bits, extra] = entry.split('/');
  if (extra !== undefined || !addr) return false;
  const family = isIP(addr);
  if (family === 0) return false;
  return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128));
}

/**
 * One WEBHOOK_ALLOW_PRIVATE_HOSTS entry: an IP address or range, a host name, or a host name with the
 * address or range it may point to (`hr.internal.example=10.20.0.0/16`). Empty entries are ignored.
 */
function isAllowListEntry(entry: string): boolean {
  if (entry === '') return true;
  const [name, range, extra] = entry.split('=');
  if (extra !== undefined || !name) return false;
  if (range !== undefined) return HOST_NAME.test(name.trim()) && isIP(name.trim()) === 0 && isAddressOrRange(range.trim());
  return isAddressOrRange(entry) || (!entry.includes('/') && HOST_NAME.test(entry));
}

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url().default('mysql://skillforge:skillforge@127.0.0.1:3306/skillforge'),
  DB_POOL_SIZE: z.coerce.number().int().positive().default(10),
  REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
  REDIS_KEY_PREFIX: z.string().default('sf:'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  // Signs certificates (ADR-018). Required in production; never change it unless it leaked, because
  // certificates signed with the old value can then no longer be checked.
  CERT_SIGNING_SECRET: z.string().min(32, 'CERT_SIGNING_SECRET must be at least 32 characters').optional(),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  // The server's host name, e.g. skillforge.equest.solutions. When set, the app's address and the Google
  // redirect address are worked out from it, so changing the host name means changing this one value.
  SERVER_NAME: z
    .string()
    .regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i, 'SERVER_NAME must be a host name such as skillforge.equest.solutions')
    .optional(),
  APP_BASE_URL: z.string().url().optional(),
  COOKIE_SECURE: bool,
  AUTH_DEV_LOGIN: bool,
  // Password sign-in, the fallback when Google is unavailable (ADR-015). On unless set to false.
  AUTH_PASSWORD_LOGIN: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v !== 'false' && v !== '0'),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().url().optional(),
  GOOGLE_HOSTED_DOMAIN: z.string().optional(),
  // Google Directory sync (ADR-027). Off by default; the app works the same without it.
  GOOGLE_DIRECTORY_SYNC: bool,
  // Path to the service account's JSON key file (never the key itself). The file must not be readable by every user.
  GOOGLE_SERVICE_ACCOUNT_KEY_FILE: z
    .string()
    .max(1000)
    .refine((v) => !v.trim().startsWith('{'), 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE must be the path to the key file, not the key itself')
    .optional(),
  // A Google Workspace admin the service account acts as (domain-wide delegation).
  GOOGLE_DIRECTORY_ADMIN_EMAIL: z.string().email('GOOGLE_DIRECTORY_ADMIN_EMAIL must be an email address').optional(),
  // Comma-separated org unit paths such as /Engineering,/Sales. Empty: the whole directory.
  GOOGLE_DIRECTORY_ORG_UNITS: z.string().max(2000).optional(),
  // Offboard people who are no longer in the directory (or are suspended there). Off: they are only listed.
  GOOGLE_DIRECTORY_OFFBOARD_MISSING: bool,
  // Let the nightly run apply its own preview. Off: it only prepares a preview for an admin to apply.
  GOOGLE_DIRECTORY_AUTO_APPLY: bool,
  // Hour of the day (UTC) after which the nightly run starts.
  GOOGLE_DIRECTORY_SYNC_HOUR_UTC: z.coerce.number().int().min(0).max(23).default(2),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(20),
  // Session refresh (every page load and every few minutes) has its own, larger bucket per address, so an
  // office behind one internet address is not signed out by the sign-in limit.
  REFRESH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  HOST: z.string().default('0.0.0.0'),
  // Which proxies may set X-Forwarded-For. Default: private networks only (nginx in the Docker network).
  TRUST_PROXY: z.string().default('loopback, linklocal, uniquelocal'),
  // Uploaded files (ADR-011). Same folder with and without Docker.
  FILE_STORAGE_DIR: z.string().default('/var/lib/skillforge/files'),
  // Storage limits and purge (ADR-011 addendum). Uploads are refused when the disk would drop below
  // STORAGE_MIN_FREE_MB, or a company would pass STORAGE_QUOTA_GB (0 = no quota).
  STORAGE_MIN_FREE_MB: z.coerce.number().int().min(0).default(2048),
  STORAGE_QUOTA_GB: z.coerce.number().min(0).default(50),
  // Files of deleted assets are removed from disk this many days after deletion, unless a published version uses them.
  STORAGE_PURGE_AFTER_DAYS: z.coerce.number().int().min(1).default(30),
  UPLOAD_MAX_CONCURRENT_PER_USER: z.coerce.number().int().min(1).max(50).default(3),
  // SCORM packages (ADR-026): most files and most unpacked megabytes one ZIP may hold (zip bomb guard).
  SCORM_MAX_FILES: z.coerce.number().int().min(10).max(100000).default(5000),
  SCORM_MAX_UNPACKED_MB: z.coerce.number().int().min(10).max(20000).default(1024),
  // Email over SMTP (ADR-021). Email is off while SMTP_HOST is empty: nothing is sent and the app works as usual.
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  // true: TLS from the first byte (usually port 465). false: STARTTLS on port 587 or 25.
  SMTP_SECURE: bool,
  // Both optional: relays that allow the server by IP address need no sign-in.
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  // The sender, e.g. "SkillForge <skillforge@your-company.example>". Required when SMTP_HOST is set.
  MAIL_FROM: z.string().max(200).optional(),
  // Stays well under relay limits (Google Workspace allows far more).
  MAIL_MAX_PER_MINUTE: z.coerce.number().int().min(1).max(600).default(20),
  // Webhooks (ADR-023): company-internal receivers that may have private addresses. Comma-separated
  // IP addresses or ranges (any host may point there), host=range pairs (that host may point into that range
  // only, e.g. hr.internal.example=10.20.0.0/16), or host names alone (company network ranges only, never
  // loopback). Empty: public addresses only.
  WEBHOOK_ALLOW_PRIVATE_HOSTS: z
    .string()
    .max(2000)
    .refine((v) => v.split(',').every((e) => isAllowListEntry(e.trim())), 'WEBHOOK_ALLOW_PRIVATE_HOSTS must list IP addresses or ranges such as 10.20.0.0/16, host names, or host names with a range such as hr.internal.example=10.20.0.0/16, separated by commas')
    .optional(),
  // Virus scan of homework hand-in files (TD-WR1, ADR-029). Off while CLAMAV_HOST is empty: files are stored as before.
  // When set, every hand-in file is sent to this ClamAV daemon (clamd, TCP) before it is stored.
  CLAMAV_HOST: z
    .string()
    .refine((v) => HOST_NAME.test(v) || isIP(v) !== 0, 'CLAMAV_HOST must be a host name or IP address such as 127.0.0.1 or clamav')
    .optional(),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  // For one whole scan. A 25 MB file usually takes well under a second.
  CLAMAV_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
  // Resource tracker (ADR-033, ADR-034). Both parts are off by default; the app works the same without them.
  // TRACKER_SYNC: pull bookings, leave and holidays. TRACKER_SIGN_IN: check passwords with the tracker.
  TRACKER_SYNC: z.enum(['on', 'off']).default('off'),
  TRACKER_SIGN_IN: z.enum(['on', 'off']).default('off'),
  // The tracker backend's API address. Plain http only to 127.0.0.1, ::1 or localhost, and only outside production.
  TRACKER_BASE_URL: z.string().url('TRACKER_BASE_URL must be an address such as http://127.0.0.1:5000/api').max(500).optional(),
  // Production on one server: the tracker's integration socket (security review M8), used instead of TRACKER_BASE_URL.
  TRACKER_SOCKET_PATH: z.string().regex(/^\/[^\0]{1,200}$/, 'TRACKER_SOCKET_PATH must be an absolute path such as /run/resource-tracker/integration.sock').optional(),
  // The tracker's read-only integration key (from its scripts/new-integration-key.js). Never logged.
  TRACKER_API_KEY: z
    .string()
    .regex(/^rtk_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/, 'TRACKER_API_KEY must be the key printed by the tracker, rtk_<8 hex>_<43 characters>')
    .optional(),
  // People are matched by email at this domain; tracker sign-in applies to the company with this primary domain.
  TRACKER_EMAIL_DOMAIN: z.string().regex(HOST_NAME, 'TRACKER_EMAIL_DOMAIN must be a domain such as equestsolutions.net').default('equestsolutions.net'),
  TRACKER_SYNC_NEAR_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
  TRACKER_SYNC_FULL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  TRACKER_WEEKS_BACK: z.coerce.number().int().min(0).max(8).default(1),
  TRACKER_WEEKS_AHEAD: z.coerce.number().int().min(1).max(15).default(8),
  TRACKER_BACKFILL_FROM: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'TRACKER_BACKFILL_FROM must be a date such as 2026-01-01').default('2026-01-01'),
  // Project statuses whose confirmed bookings count as work (Nishit's open decision; safe default).
  TRACKER_COUNTED_PROJECT_STATUSES: z.string().max(500).default('Active,Pipeline'),
  TRACKER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
  TRACKER_SIGN_IN_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).default(5000),
  TRACKER_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  TRACKER_MAX_RESPONSE_MB: z.coerce.number().int().min(1).max(100).default(10),
  // Tests and local development only: pins the server clock to this moment (ISO 8601 with a time zone,
  // e.g. 2026-12-16T10:00:00Z), so date rules such as "overdue" give the same results every day.
  // Refused when NODE_ENV is production.
  SKILLFORGE_FIXED_NOW: z
    .string()
    .datetime({ offset: true, message: 'SKILLFORGE_FIXED_NOW must be a date and time such as 2026-12-16T10:00:00Z' })
    .optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

/**
 * Fixed certificate signing secret for development and tests only. Production refuses to start
 * without its own CERT_SIGNING_SECRET.
 */
export const DEV_CERT_SIGNING_SECRET = 'development-only-certificate-signing-secret';

export type AppConfig = Omit<z.infer<typeof schema>, 'APP_BASE_URL' | 'CERT_SIGNING_SECRET'> & {
  APP_BASE_URL: string;
  CERT_SIGNING_SECRET: string;
  googleEnabled: boolean;
  cookieSecure: boolean;
  /** SMTP_HOST is set (ADR-021). */
  emailEnabled: boolean;
  /** CLAMAV_HOST is set (ADR-029): hand-in files are scanned before they are stored. */
  virusScanEnabled: boolean;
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
  // Fail closed: development login needs NODE_ENV explicitly set to development or test.
  if (c.AUTH_DEV_LOGIN && c.NODE_ENV === 'production') {
    throw new Error('AUTH_DEV_LOGIN is only allowed when NODE_ENV is explicitly development or test');
  }
  // Fail closed, like development login: a pinned clock is for tests and local development only.
  if (c.SKILLFORGE_FIXED_NOW && c.NODE_ENV === 'production') {
    throw new Error('SKILLFORGE_FIXED_NOW is only allowed when NODE_ENV is explicitly development or test');
  }
  if (!c.CERT_SIGNING_SECRET && c.NODE_ENV === 'production') {
    throw new Error('Invalid configuration: CERT_SIGNING_SECRET is required in production (at least 32 characters; generate with: openssl rand -base64 48)');
  }
  const emailEnabled = Boolean(c.SMTP_HOST);
  if (emailEnabled && !c.MAIL_FROM) {
    throw new Error('Invalid configuration: MAIL_FROM is required when SMTP_HOST is set (for example: SkillForge <skillforge@your-company.example>)');
  }
  if (c.TRACKER_WEEKS_BACK + c.TRACKER_WEEKS_AHEAD > 16) {
    throw new Error('Invalid configuration: TRACKER_WEEKS_BACK plus TRACKER_WEEKS_AHEAD may be at most 16 (the tracker answers at most 120 days at a time)');
  }
  if (c.SMTP_PASSWORD && !c.SMTP_USER) {
    throw new Error('Invalid configuration: SMTP_PASSWORD is set but SMTP_USER is empty');
  }
  // An explicit APP_BASE_URL or GOOGLE_REDIRECT_URI still wins, for setups that need a different address.
  const appBaseUrl = (c.APP_BASE_URL ?? (c.SERVER_NAME ? `https://${c.SERVER_NAME}` : 'http://localhost:5173')).replace(/\/+$/, '');
  const googleRedirectUri = c.GOOGLE_REDIRECT_URI ?? `${appBaseUrl}/api/v1/auth/google/callback`;
  const googleEnabled = Boolean(c.GOOGLE_CLIENT_ID && c.GOOGLE_CLIENT_SECRET);
  // Secure cookies unless the app itself is served over plain http (local development).
  const cookieSecure = cleaned.COOKIE_SECURE === undefined ? !appBaseUrl.startsWith('http://') : c.COOKIE_SECURE;
  const certSecret = c.CERT_SIGNING_SECRET ?? DEV_CERT_SIGNING_SECRET;
  return { ...c, CERT_SIGNING_SECRET: certSecret, APP_BASE_URL: appBaseUrl, GOOGLE_REDIRECT_URI: googleRedirectUri, googleEnabled, cookieSecure, emailEnabled, virusScanEnabled: Boolean(c.CLAMAV_HOST) };
}

/**
 * Pins the server clock when SKILLFORGE_FIXED_NOW is set (development and tests only; loadConfig refuses
 * it in production). Does nothing otherwise, so a clock pinned by a test stays pinned.
 */
export function applyClockSetting(config: Pick<AppConfig, 'NODE_ENV' | 'SKILLFORGE_FIXED_NOW'>): void {
  if (!config.SKILLFORGE_FIXED_NOW) return;
  if (config.NODE_ENV === 'production') throw new Error('SKILLFORGE_FIXED_NOW is only allowed when NODE_ENV is explicitly development or test');
  clock.pin(config.SKILLFORGE_FIXED_NOW);
}
