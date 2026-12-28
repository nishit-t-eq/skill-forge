import { z } from 'zod';

/** Emails the worker can send (ADR-021; review emails ADR-024). */
export const EMAIL_TEMPLATES = [
  'ASSIGNMENT_CREATED',
  'ASSIGNMENT_CHANGED',
  'ASSIGNMENT_CANCELLED',
  'DUE_SOON',
  'OVERDUE',
  'OVERDUE_MANAGER',
  'CERTIFICATE_ISSUED',
  'REVIEW_NEEDED',
  'REVIEW_OVERRIDDEN',
  'GRADING_NEEDED',
  'REVIEW_DECIDED',
  'PURGE_FINISHED',
  'BREAK_GLASS_USED',
  'TEST',
] as const;
export type EmailTemplate = (typeof EMAIL_TEMPLATES)[number];

export const EMAIL_STATUSES = ['PENDING', 'SENT', 'FAILED', 'SKIPPED'] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

/** Why an email was not sent. Recorded on SKIPPED rows. */
export const EMAIL_SKIP_REASONS = ['EMAIL_OFF', 'OPTED_OUT', 'INACTIVE', 'NO_EMAIL', 'NO_LONGER_NEEDED'] as const;
export type EmailSkipReason = (typeof EMAIL_SKIP_REASONS)[number];

/** Plain-English names for the admin screen. */
export const EMAIL_TEMPLATE_LABELS: Record<EmailTemplate, string> = {
  ASSIGNMENT_CREATED: 'New training assigned',
  ASSIGNMENT_CHANGED: 'Training dates or hours changed',
  ASSIGNMENT_CANCELLED: 'Training cancelled',
  DUE_SOON: 'Training due soon',
  OVERDUE: 'Training overdue',
  OVERDUE_MANAGER: 'Team member overdue (manager copy)',
  CERTIFICATE_ISSUED: 'Certificate issued',
  REVIEW_NEEDED: 'Attempt needs your review (manager)',
  REVIEW_OVERRIDDEN: 'Review decision changed by L&D (manager)',
  GRADING_NEEDED: 'Work ready to grade (manager)',
  REVIEW_DECIDED: 'Result after a review or grading',
  PURGE_FINISHED: 'Data purge finished or failed',
  BREAK_GLASS_USED: 'Emergency sign-in used (Super Admins)',
  TEST: 'Test email',
};

export const EMAIL_SKIP_REASON_LABELS: Record<EmailSkipReason, string> = {
  EMAIL_OFF: 'Email is off',
  OPTED_OUT: 'Person turned emails off',
  INACTIVE: 'Person is not active',
  NO_EMAIL: 'No email address',
  NO_LONGER_NEEDED: 'No longer needed: changed back or cancelled before it was sent',
};

/** Security alerts: sent even to people who turned off "Email me about my training". */
export const ALWAYS_SENT_EMAILS: readonly EmailTemplate[] = ['BREAK_GLASS_USED'];

/** Tries per email before it is marked FAILED, and the wait in minutes after each failed try (about an hour in all). */
export const EMAIL_MAX_TRIES = 5;
export const EMAIL_RETRY_DELAYS_MINUTES = [1, 5, 15, 40] as const;

/**
 * Minutes to wait before the next try, after `tries` failed tries; null when no tries are left.
 */
export function emailRetryDelayMinutes(tries: number): number | null {
  if (tries < 1 || tries >= EMAIL_MAX_TRIES) return null;
  return EMAIL_RETRY_DELAYS_MINUTES[tries - 1] ?? null;
}

/** One's own notification choices. */
export const notificationSettingsSchema = z.object({ emailTraining: z.boolean() }).strict();
export type NotificationSettingsInput = z.infer<typeof notificationSettingsSchema>;

export interface NotificationSettings {
  /** "Email me about my training". On by default. */
  emailTraining: boolean;
  /** Whether this server sends email at all (SMTP_HOST set). */
  emailEnabled: boolean;
}

export interface EmailNotificationItem {
  id: string;
  template: EmailTemplate;
  status: EmailStatus;
  skipReason: EmailSkipReason | null;
  recipient: { id: string; fullName: string; email: string };
  tries: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

/** The Super Admin email panel. No user name or password is ever returned. */
export interface EmailStatusResponse {
  enabled: boolean;
  settings: {
    host: string | null;
    port: number;
    /** true: TLS from the start (port 465). false: STARTTLS when the server offers it. */
    secure: boolean;
    from: string | null;
    /** Whether a user name is set (relays that allow by IP address need none). */
    signsIn: boolean;
    maxPerMinute: number;
  };
  /** Counts over the last 7 days. */
  last7Days: Record<EmailStatus, number>;
  recent: EmailNotificationItem[];
}

export interface EmailTestResult {
  status: 'SENT' | 'FAILED';
  to: string;
  error: string | null;
}
