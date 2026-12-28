import type { TrackerSettingsView, TrackerSwitchState } from '@skillforge/shared';
import type { AppConfig } from '../../../config/config';

/** Hosts SkillForge may call over plain http: the same server only (ADR-033 item 3). */
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

type TrackerConfig = Pick<
  AppConfig,
  | 'TRACKER_SYNC'
  | 'TRACKER_SIGN_IN'
  | 'TRACKER_BASE_URL'
  | 'TRACKER_SOCKET_PATH'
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
> &
  Partial<Pick<AppConfig, 'NODE_ENV'>>;

export interface TrackerSettings {
  sync: TrackerSwitchState;
  signIn: TrackerSwitchState;
  /** Plain reasons when a part is `incomplete`. */
  problems: string[];
  /**
   * Normalised, without a trailing slash; null when missing or refused. With a socket it is
   * `http://localhost/api` and only gives the request paths.
   */
  baseUrl: string | null;
  /** The tracker's integration socket (security review M8); null when calls go over the network. */
  socketPath: string | null;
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

/** The base path of the integration endpoints when calling over the socket. */
export const SOCKET_BASE_URL = 'http://localhost/api';

/** Shown first while tracker sign-in is on but cannot be used (security review M1). */
export const SIGN_IN_INCOMPLETE =
  'Tracker sign-in is on but its settings are incomplete, so it fails closed: until this is fixed, only local accounts and Super Admins with a SkillForge password (break-glass) can sign in.';

/**
 * Resource tracker settings (ADR-033, ADR-034). Each part is `off` unless turned on, and `incomplete` when it
 * is on but the address or key is missing or refused. Nothing runs and no password is sent unless `on`.
 * Incomplete sign-in fails closed: it never brings back the SkillForge passwords of tracker people (M1).
 * In production the tracker must be reached over its socket or over https (M8): plain http on the same server
 * cannot prove that the answer comes from the tracker.
 */
export function trackerSettings(config: TrackerConfig): TrackerSettings {
  const problems: string[] = [];
  const wanted = config.TRACKER_SYNC === 'on' || config.TRACKER_SIGN_IN === 'on';
  let baseUrl: string | null = null;
  let socketPath: string | null = null;
  if (config.TRACKER_SOCKET_PATH) {
    socketPath = config.TRACKER_SOCKET_PATH;
    baseUrl = SOCKET_BASE_URL;
  } else if (config.TRACKER_BASE_URL) {
    const p = baseUrlProblem(config.TRACKER_BASE_URL);
    if (p) problems.push(p);
    else if ((config.NODE_ENV ?? 'production') === 'production' && new URL(config.TRACKER_BASE_URL).protocol === 'http:') {
      problems.push(
        'In production, plain http to the tracker is refused: any program on the server could answer in its place. Set TRACKER_SOCKET_PATH to the tracker\'s integration socket (or use https).',
      );
    } else baseUrl = config.TRACKER_BASE_URL.replace(/\/+$/, '');
  } else if (wanted) {
    problems.push('TRACKER_SOCKET_PATH is empty: set the tracker\'s integration socket, for example /run/resource-tracker/integration.sock.');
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
  const sync = state(config.TRACKER_SYNC);
  if (signIn === 'incomplete') problems.unshift(SIGN_IN_INCOMPLETE);
  if (signIn !== 'off' && sync === 'off') {
    // Security review H2: without the sync, SkillForge never learns who was deactivated in the tracker.
    problems.push(
      'TRACKER_SIGN_IN is on but TRACKER_SYNC is off: people deactivated in the tracker cannot sign in again, but sessions they already have are not ended. Turn the sync on too.',
    );
  }
  return {
    sync,
    signIn,
    problems: wanted ? problems : [],
    baseUrl,
    socketPath,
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
  if (s.socketPath) address = `unix:${s.socketPath}`;
  else if (s.baseUrl) {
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
