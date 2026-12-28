import { z } from 'zod';
import { addDays, mondayOf } from './matrix';
import { calendarDate } from './schemas';

// ---------- API keys (ADR-023) ----------

/** What a key may do. A key can do nothing else: no normal user route accepts it. */
export const API_KEY_SCOPES = ['resource-sync:write', 'training-status:read'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export const API_KEY_SCOPE_LABELS: Record<ApiKeyScope, string> = {
  'resource-sync:write': 'Send project allocations and bench hours',
  'training-status:read': 'Read a person’s training status',
};

/** Requests one key may make per minute. */
export const API_KEY_REQUESTS_PER_MINUTE = 120;
/** Failed API key checks (wrong, expired or revoked key) one client address may make per minute. */
export const API_KEY_FAILED_CHECKS_PER_MINUTE = 30;
/** Records one resource-sync call may carry. */
export const RESOURCE_SYNC_MAX_RECORDS = 500;

export const createApiKeySchema = z
  .object({
    name: z.string().trim().min(1, 'Enter a name').max(120),
    scopes: z.array(z.enum(API_KEY_SCOPES)).min(1, 'Choose at least one permission').max(API_KEY_SCOPES.length),
    /** Last day the key works (inclusive). Null: no expiry. */
    expiresOn: calendarDate.nullable().optional(),
  })
  .strict();
export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;

export type ApiKeyStatus = 'ACTIVE' | 'EXPIRED' | 'REVOKED';

export interface ApiKeyItem {
  id: string;
  name: string;
  /** e.g. "sfk_3f9a1c0b7d2e_…": enough to recognise the key, not to use it. */
  displayPrefix: string;
  scopes: ApiKeyScope[];
  status: ApiKeyStatus;
  createdAt: string;
  createdBy: { id: string; fullName: string } | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface ApiKeyListResponse {
  keys: ApiKeyItem[];
}

/** Returned once, when the key is created. The full key is never shown again. */
export interface CreatedApiKey {
  key: ApiKeyItem;
  token: string;
}

export function apiKeyStatus(revokedAt: Date | string | null, expiresAt: Date | string | null, now: Date = new Date()): ApiKeyStatus {
  if (revokedAt) return 'REVOKED';
  if (expiresAt && new Date(expiresAt).getTime() <= now.getTime()) return 'EXPIRED';
  return 'ACTIVE';
}

// ---------- Webhooks (ADR-023) ----------

/** Events an endpoint can subscribe to: the six of master spec 13.1. */
export const WEBHOOK_EVENTS = ['assignment.created', 'assignment.completed', 'attempt.submitted', 'attempt.flagged', 'certificate.issued', 'user.offboarded'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
/** Event name of the "Send test event" button. */
export const WEBHOOK_TEST_EVENT = 'webhook.test';

export const WEBHOOK_EVENT_LABELS: Record<WebhookEvent, string> = {
  'assignment.created': 'Training assigned',
  'assignment.completed': 'Training completed (every course passed)',
  'attempt.submitted': 'Test, exam or homework handed in',
  'attempt.flagged': 'Attempt held for review or voided by the checks',
  'certificate.issued': 'Certificate issued',
  'user.offboarded': 'Person left (deactivated)',
};

/** Minutes to wait after each failed try: 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours; then FAILED. */
export const WEBHOOK_RETRY_DELAYS_MINUTES = [1, 5, 30, 120, 360] as const;
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_DELAYS_MINUTES.length + 1;
/** An endpoint is turned off after this many failed tries in a row. */
export const WEBHOOK_AUTO_DISABLE_AFTER = 50;
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** Characters of the receiver's response kept for troubleshooting. */
export const WEBHOOK_RESPONSE_EXCERPT_MAX = 500;
/** Deliveries listed per endpoint on the Integrations page. */
export const WEBHOOK_RECENT_DELIVERIES = 50;

/** Minutes to wait after `attempts` failed tries; null when no tries are left. */
export function webhookRetryDelayMinutes(attempts: number): number | null {
  if (attempts < 1 || attempts >= WEBHOOK_MAX_ATTEMPTS) return null;
  return WEBHOOK_RETRY_DELAYS_MINUTES[attempts - 1] ?? null;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Checks the address itself (not where it points): an absolute https URL without a user name or password.
 * `http://localhost` (and 127.0.0.1, [::1]) only when `allowHttpLocalhost` (development and tests).
 * Returns a plain-English problem, or null. The API also checks where the host name points.
 */
export function webhookUrlProblem(raw: string, opts: { allowHttpLocalhost: boolean }): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'Enter a full address that starts with https://';
  }
  if (url.username || url.password) return 'The address must not contain a user name or password.';
  if (url.hash) return 'The address must not contain a # part.';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && opts.allowHttpLocalhost && LOCAL_HOSTS.has(url.hostname.toLowerCase())) return null;
  return 'The address must start with https://';
}

const webhookFields = {
  name: z.string().trim().min(1, 'Enter a name').max(120),
  url: z.string().trim().min(1).max(500),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, 'Choose at least one event').max(WEBHOOK_EVENTS.length),
};

export const createWebhookSchema = z.object(webhookFields).strict();
export type CreateWebhookInput = z.infer<typeof createWebhookSchema>;

export const updateWebhookSchema = z
  .object({ ...webhookFields, active: z.boolean() })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');
export type UpdateWebhookInput = z.infer<typeof updateWebhookSchema>;

export type WebhookDeliveryStatus = 'PENDING' | 'DELIVERED' | 'FAILED' | 'RETRYING';

export const WEBHOOK_DELIVERY_STATUS_LABELS: Record<WebhookDeliveryStatus, string> = {
  PENDING: 'Waiting',
  RETRYING: 'Will try again',
  DELIVERED: 'Delivered',
  FAILED: 'Failed',
};

export interface WebhookEndpointItem {
  id: string;
  name: string;
  url: string;
  events: WebhookEvent[];
  active: boolean;
  /** Set when SkillForge turned the endpoint off itself. */
  disabledReason: 'TOO_MANY_FAILURES' | null;
  disabledAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
  lastDelivery: { status: WebhookDeliveryStatus; statusCode: number | null; at: string } | null;
}

export interface WebhookListResponse {
  endpoints: WebhookEndpointItem[];
  events: { type: WebhookEvent; label: string }[];
}

/** Returned once, when the endpoint is created or its secret is replaced. */
export interface WebhookWithSecret {
  endpoint: WebhookEndpointItem;
  secret: string;
}

export interface WebhookDeliveryItem {
  id: number;
  eventType: string;
  isTest: boolean;
  status: WebhookDeliveryStatus;
  attempts: number;
  statusCode: number | null;
  error: string | null;
  responseExcerpt: string | null;
  durationMs: number | null;
  createdAt: string;
  lastAttemptAt: string | null;
  nextRetryAt: string | null;
  deliveredAt: string | null;
}

export interface WebhookDeliveriesResponse {
  deliveries: WebhookDeliveryItem[];
}

// ---------- Inbound resource sync (master spec 13.2) ----------

/** The envelope: records are checked one by one, so one bad record does not reject the call. */
export const resourceSyncEnvelopeSchema = z
  .object({ records: z.array(z.unknown()).min(1, 'Send at least one record').max(RESOURCE_SYNC_MAX_RECORDS, `At most ${RESOURCE_SYNC_MAX_RECORDS} records per call`) })
  .strict();

export const resourceSyncRecordSchema = z
  .object({
    employee_email: z.string().trim().email().max(190),
    week_start: calendarDate,
    model: z.enum(['DEDICATED', 'FLOATING', 'BENCH', 'UNASSIGNED']),
    deployed_hours: z.number().min(0).max(80).optional(),
    bench_hours: z.number().min(0).max(80).optional(),
    daily_allocations: z
      .array(z.object({ date: calendarDate, project: z.string().trim().min(1).max(150), hours: z.number().positive().max(24) }).strict())
      .max(100),
  })
  .strict();
export type ResourceSyncRecord = z.infer<typeof resourceSyncRecordSchema>;

/**
 * Rules a well-formed record must also meet: the week starts on a Monday, every allocation falls in that
 * week, and no day has more than 24 hours. Returns the problems (empty when the record is fine).
 */
export function resourceSyncRecordProblems(rec: ResourceSyncRecord): string[] {
  const problems: string[] = [];
  if (mondayOf(rec.week_start) !== rec.week_start) problems.push(`week_start ${rec.week_start} is not a Monday`);
  const weekEnd = addDays(rec.week_start, 6);
  const perDay = new Map<string, number>();
  for (const d of rec.daily_allocations) {
    if (d.date < rec.week_start || d.date > weekEnd) problems.push(`allocation date ${d.date} is outside the week ${rec.week_start} to ${weekEnd}`);
    perDay.set(d.date, (perDay.get(d.date) ?? 0) + d.hours);
  }
  for (const [date, hours] of perDay) if (hours > 24) problems.push(`allocations on ${date} add up to ${hours} hours (more than 24)`);
  return problems;
}

/** Notes on a record that was applied, e.g. deployed_hours not matching the allocations sent. */
export function resourceSyncRecordWarnings(rec: ResourceSyncRecord): string[] {
  const warnings: string[] = [];
  if (rec.deployed_hours !== undefined) {
    const total = Math.round(rec.daily_allocations.reduce((s, d) => s + d.hours, 0) * 100) / 100;
    if (Math.abs(total - rec.deployed_hours) > 0.01) {
      warnings.push(`deployed_hours is ${rec.deployed_hours} but the daily allocations add up to ${total}; the allocations are used`);
    }
  }
  if (rec.bench_hours !== undefined) {
    warnings.push('bench_hours is not stored: SkillForge works out bench time from working hours minus allocations');
  }
  return warnings;
}

/** `failed`: the record was well formed but could not be saved (only that record is undone; the reason says why). */
export type ResourceSyncRecordStatus = 'updated' | 'unknown_employee' | 'invalid' | 'failed';

export interface ResourceSyncRecordResult {
  index: number;
  employee_email: string | null;
  week_start: string | null;
  status: ResourceSyncRecordStatus;
  reasons: string[];
}

export interface ResourceSyncResponse {
  results: ResourceSyncRecordResult[];
  summary: Record<ResourceSyncRecordStatus, number>;
}

// ---------- Outbound training status (master spec 13.2) ----------

export interface TrainingStatusResponse {
  employee: { email: string; fullName: string; status: string; resourceModel: string };
  /** The date "today" refers to, in the company time zone (ADR-030). */
  date: string;
  activeAssignments: {
    id: string;
    bundle: { id: string; title: string };
    reason: string;
    startDate: string | null;
    dueDate: string | null;
    status: 'ACTIVE' | 'OVERDUE';
    progressPct: number;
    courses: { id: string; title: string; status: string; progressPct: number }[];
  }[];
  scheduledToday: { hours: number; blocks: { course: string; hours: number; type: string; status: string }[] };
  certificates: {
    number: string;
    course: { id: string; title: string };
    issuedAt: string;
    expiresAt: string | null;
    status: 'VALID' | 'EXPIRED' | 'REVOKED';
    verificationUrl: string;
  }[];
  /** Always empty for now: the exam integrity engine comes later. */
  flaggedExams: never[];
}
