import { z } from 'zod';

/**
 * Data retention console (ADR-022, master spec 11.2). SkillForge keeps everything forever; only a Super
 * Admin can purge old rows of these classes, and only after a preview and a double confirmation.
 * People, courses, versions, enrollments, certificates and files are never offered here.
 */
export const RETENTION_DATA_CLASSES = [
  'attempt_events',
  'audit_logs',
  'domain_events',
  'email_notifications',
  'flashcard_sessions',
  'guided_checkpoint_tries',
  'webhook_deliveries',
] as const;
export type RetentionDataClass = (typeof RETENTION_DATA_CLASSES)[number];

export const RETENTION_DATA_CLASS_LABELS: Record<RetentionDataClass, string> = {
  attempt_events: 'Test attempt history',
  audit_logs: 'Audit log',
  domain_events: 'System event log',
  email_notifications: 'Email history',
  flashcard_sessions: 'Flashcard sessions',
  guided_checkpoint_tries: 'Guided Learning checkpoint tries',
  webhook_deliveries: 'Webhook delivery history',
};

/** What a purge removes and what it keeps, in plain words. */
export const RETENTION_DATA_CLASS_HELP: Record<RetentionDataClass, string> = {
  attempt_events:
    'The step-by-step history of finished test attempts (started, each answer saved, submitted). All history of an attempt is removed together. The attempt, its score and result stay.',
  audit_logs: 'Who did what and when. The last year is always kept, and so is the record of every purge.',
  domain_events: 'Internal messages between parts of SkillForge that were already handled.',
  email_notifications: 'The list of emails sent, failed or skipped. Emails still waiting are kept.',
  flashcard_sessions: 'One row for each flashcard session started. Cards learned and progress stay.',
  guided_checkpoint_tries: 'Each checkpoint try with the answers chosen. Step progress and best scores stay.',
  webhook_deliveries: 'Messages sent to other company systems (webhooks) that were delivered or failed. Messages still being tried are kept.',
};

export const RETENTION_AGE_WINDOWS = ['5y', '3y', '1y', '6m', '3m'] as const;
export type RetentionAgeWindow = (typeof RETENTION_AGE_WINDOWS)[number];

export const RETENTION_AGE_WINDOW_LABELS: Record<RetentionAgeWindow, string> = {
  '5y': 'Older than 5 years',
  '3y': 'Older than 3 years',
  '1y': 'Older than 1 year',
  '6m': 'Older than 6 months',
  '3m': 'Older than 3 months',
};

const WINDOW_MONTHS: Record<RetentionAgeWindow, number> = { '5y': 60, '3y': 36, '1y': 12, '6m': 6, '3m': 3 };

/** The audit log keeps at least this many months, whatever is chosen (hard floor). */
export const AUDIT_LOG_FLOOR_MONTHS = 12;

/** Rows deleted per transaction, and the pause between transactions. */
export const PURGE_BATCH_ROWS = 2000;
export const PURGE_BATCH_PAUSE_MS = 250;

/** `today` (YYYY-MM-DD, UTC) minus whole months; the day is kept, or the month's last day when shorter. */
export function monthsBefore(today: string, months: number): string {
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) - months;
  const year = Math.floor(total / 12);
  const month = total % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** Rows older than the start (00:00 UTC) of this date are in scope. */
export function retentionCutoff(window: RetentionAgeWindow, today: string): string {
  return monthsBefore(today, WINDOW_MONTHS[window]);
}

/** The newest cutoff an audit-log purge may use: one year before today. */
export function auditLogFloor(today: string): string {
  return monthsBefore(today, AUDIT_LOG_FLOOR_MONTHS);
}

/** Age windows offered for a data class: the audit log never offers less than a year. */
export function retentionWindowsFor(dataClass: RetentionDataClass): RetentionAgeWindow[] {
  return dataClass === 'audit_logs' ? RETENTION_AGE_WINDOWS.filter((w) => WINDOW_MONTHS[w] >= AUDIT_LOG_FLOOR_MONTHS) : [...RETENTION_AGE_WINDOWS];
}

/** The exact phrase the Super Admin types: `PURGE <DATA_CLASS> BEFORE <YYYY-MM-DD>`. */
export function purgePhrase(dataClass: RetentionDataClass, cutoffDate: string): string {
  return `PURGE ${dataClass.toUpperCase()} BEFORE ${cutoffDate}`;
}

export const RETENTION_ACKNOWLEDGEMENT = 'I have kept an archive or no archive is needed';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2024-01-31.');

export const retentionPreviewSchema = z
  .object({ dataClass: z.enum(RETENTION_DATA_CLASSES), window: z.enum(RETENTION_AGE_WINDOWS) })
  .strict();
export type RetentionPreviewInput = z.infer<typeof retentionPreviewSchema>;

export const retentionPurgeSchema = z
  .object({
    dataClass: z.enum(RETENTION_DATA_CLASSES),
    window: z.enum(RETENTION_AGE_WINDOWS),
    /** The cutoff the preview showed; refused when the date has moved on since. */
    cutoffDate: ymd,
    phrase: z.string().max(150),
    acknowledged: z.literal(true, { errorMap: () => ({ message: `Tick “${RETENTION_ACKNOWLEDGEMENT}”.` }) }),
    /** The Super Admin's own password, checked again (ADR-015). Never stored or logged. */
    password: z.string().min(1, 'Enter your password.').max(200),
    archive: z.boolean().default(true),
  })
  .strict();
export type RetentionPurgeInput = z.infer<typeof retentionPurgeSchema>;

export interface RetentionPreview {
  dataClass: RetentionDataClass;
  window: RetentionAgeWindow;
  cutoffDate: string;
  /** What must be typed to confirm. */
  phrase: string;
  rows: number;
  oldestAt: string | null;
  newestAt: string | null;
  /** People and courses the rows belong to; null where that means nothing for the class. */
  people: number | null;
  courses: number | null;
  /** Finished test attempts whose history is removed (attempt_events only). */
  attempts: number | null;
  /** A rough size of the rows, from the table's average row size. */
  approxBytes: number;
}

export const PURGE_JOB_STATUSES = ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED'] as const;
export type PurgeJobStatus = (typeof PURGE_JOB_STATUSES)[number];

export const PURGE_JOB_STATUS_LABELS: Record<PurgeJobStatus, string> = {
  QUEUED: 'Waiting to start',
  RUNNING: 'Running',
  COMPLETED: 'Done',
  FAILED: 'Stopped with an error',
};

export interface PurgeJobItem {
  id: string;
  dataClass: RetentionDataClass;
  cutoffDate: string;
  status: PurgeJobStatus;
  requestedBy: { id: string; fullName: string; email: string } | null;
  /** Rows the preview counted when the purge was confirmed. */
  expectedRows: number;
  deletedRows: number;
  approxBytes: number;
  archiveRequested: boolean;
  archiveFileName: string | null;
  archiveSha256: string | null;
  archiveBytes: number | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RetentionOverview {
  /** The signed-in Super Admin has a password to confirm a purge with. */
  hasPassword: boolean;
  /** Most recent first, up to 50. */
  jobs: PurgeJobItem[];
}

/** The downloadable receipt of one purge. */
export interface PurgeReceipt {
  receipt: 'skillforge.retention.purge';
  version: 1;
  jobId: string;
  company: string;
  requestedBy: { id: string; fullName: string; email: string } | null;
  requestedAt: string;
  dataClass: RetentionDataClass;
  cutoffDate: string;
  rule: string;
  status: PurgeJobStatus;
  startedAt: string | null;
  finishedAt: string | null;
  counts: { previewed: number; deleted: number };
  approxBytes: number;
  archive: { requested: boolean; fileName: string | null; sha256: string | null; bytes: number | null };
  error: string | null;
}

/** A soft-deleted course or bundle on the Archived / Deleted view (spec 11.1). */
export interface DeletedCourseItem {
  id: string;
  title: string;
  deletedAt: string;
  publishedVersions: number;
  /** Files the draft uses that the storage purge removed for good; Restore is refused while above 0. */
  purgedFiles: string[];
}

export interface DeletedBundleItem {
  id: string;
  title: string;
  deletedAt: string;
  courseCount: number;
}
