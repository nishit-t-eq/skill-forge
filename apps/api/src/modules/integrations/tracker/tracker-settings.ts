import type { TrackerSettingsView, TrackerSwitchState } from '@skillforge/shared';
import type { AppConfig } from '../../../config/config';

/** Hosts SkillForge may call over plain http: the same server only (ADR-033 item 3). */
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

type TrackerConfig = Pick<
  AppConfig,
  | 'TRACKER_SYNC'
  | 'TRACKER_SIGN_IN'
  | 'TRACKER_BASE_URL'
  | 'TRACKER_API_KEY'
  | 'TRACKER_EMAIL_DOMAIN'
  | 'TRACKER_SYNC_NEAR_MINUTES'
  | 'TRACKER_SYNC_FULL_MINUTES'
  | 'TRACKER_WEEKS_BACK'
  | 'TRACKER_WEEKS_AHEAD'
  | 'TRACKER_BACKFILL_FROM'
  | 'TRACKER_COUNTED_PROJECT_STATUSES'
  | 'TRACKER_TIMEOUT_MS'
  | 'TRACKER_SIGN_IN_TIMEOUT_MS'
  | 'TRACKER_RETRIES'
  | 'TRACKER_MAX_RESPONSE_MB'
  | 'AUTH_PASSWORD_LOGIN'
>;

export interface TrackerSettings {
  sync: TrackerSwitchState;
  signIn: TrackerSwitchState;
  /** Plain reasons when a part is `incomplete`. */
  problems: string[];
  /** Normalised, without a trailing slash; null when missing or refused. */
  baseUrl: string | null;
  /** Kept only here and in the client; never put in a view, log line or error. */
  apiKey: string | null;
  emailDomain: string;
  nearMinutes: number;
  fullMinutes: number;
  weeksBack: number;
  weeksAhead: number;
  backfillFrom: string;
  /** Lower case, for comparing with the tracker's project status. */
  countedStatuses: string[];
  timeoutMs: number;
  signInTimeoutMs: number;
  retries: number;
  maxResponseBytes: number;
}

/** Why a tracker address cannot be used, or null when it can. */
export function baseUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'TRACKER_BASE_URL is not a valid address.';
  }
  if (url.username || url.password) return 'TRACKER_BASE_URL must not contain a user name or password.';
  if (url.search || url.hash) return 'TRACKER_BASE_URL must not contain a query string or #.';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:') {
    return LOOPBACK_HOSTS.has(url.hostname)
      ? null
      : 'TRACKER_BASE_URL may use plain http only for 127.0.0.1, ::1 or localhost (the same server); use https for any other host.';
  }
  return 'TRACKER_BASE_URL must start with http:// or https://.';
}

/**
 * Resource tracker settings (ADR-033, ADR-034). Each part is `off` unless turned on, and `incomplete` when it
 * is on but the address or key is missing or refused. Nothing runs and no password is sent unless `on`.
 */
export function trackerSettings(config: TrackerConfig): TrackerSettings {
  const problems: string[] = [];
  const wanted = config.TRACKER_SYNC === 'on' || config.TRACKER_SIGN_IN === 'on';
  let baseUrl: string | null = null;
  if (config.TRACKER_BASE_URL) {
    const p = baseUrlProblem(config.TRACKER_BASE_URL);
    if (p) problems.push(p);
    else baseUrl = config.TRACKER_BASE_URL.replace(/\/+$/, '');
  } else if (wanted) {
    problems.push('TRACKER_BASE_URL is empty: set the tracker backend address, for example http://127.0.0.1:5000/api.');
  }
  const apiKey = config.TRACKER_API_KEY ?? null;
  if (!apiKey && wanted) problems.push('TRACKER_API_KEY is empty: set the integration key the tracker printed.');
  const ready = Boolean(baseUrl && apiKey);
  const state = (v: 'on' | 'off'): TrackerSwitchState => (v === 'off' ? 'off' : ready ? 'on' : 'incomplete');
  let signIn = state(config.TRACKER_SIGN_IN);
  if (signIn === 'on' && !config.AUTH_PASSWORD_LOGIN) {
    // Tracker passwords are typed into the password form, which this setting hides.
    problems.push('TRACKER_SIGN_IN needs AUTH_PASSWORD_LOGIN=true (the password form).');
    signIn = 'incomplete';
  }
  return {
    sync: state(config.TRACKER_SYNC),
    signIn,
    problems: wanted ? problems : [],
    baseUrl,
    apiKey,
    emailDomain: config.TRACKER_EMAIL_DOMAIN.toLowerCase(),
    nearMinutes: config.TRACKER_SYNC_NEAR_MINUTES,
    fullMinutes: config.TRACKER_SYNC_FULL_MINUTES,
    weeksBack: config.TRACKER_WEEKS_BACK,
    weeksAhead: config.TRACKER_WEEKS_AHEAD,
    backfillFrom: config.TRACKER_BACKFILL_FROM,
    countedStatuses: parseStatusList(config.TRACKER_COUNTED_PROJECT_STATUSES),
    timeoutMs: config.TRACKER_TIMEOUT_MS,
    signInTimeoutMs: config.TRACKER_SIGN_IN_TIMEOUT_MS,
    retries: config.TRACKER_RETRIES,
    maxResponseBytes: config.TRACKER_MAX_RESPONSE_MB * 1024 * 1024,
  };
}

/** `Active, Pipeline` → `['active', 'pipeline']`; blanks and repeats dropped. */
export function parseStatusList(raw: string): string[] {
  return [...new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

/** What admins see: never the key, and the address only as host and port. */
export function trackerSettingsView(s: TrackerSettings): TrackerSettingsView {
  let address: string | null = null;
  if (s.baseUrl) {
    const u = new URL(s.baseUrl);
    address = `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  }
  return {
    sync: s.sync,
    signIn: s.signIn,
    problems: s.problems,
    address,
    keySet: Boolean(s.apiKey),
    emailDomain: s.emailDomain,
    nearMinutes: s.nearMinutes,
    fullMinutes: s.fullMinutes,
    weeksBack: s.weeksBack,
    weeksAhead: s.weeksAhead,
    backfillFrom: s.backfillFrom,
    countedStatuses: s.countedStatuses,
  };
}
