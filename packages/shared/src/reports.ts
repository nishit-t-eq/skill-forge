import { z } from 'zod';
import { CERTIFICATE_STATUSES } from './certificates';
import { INTEGRITY_EVENT_LABELS, REVIEW_ACTION_LABELS, type IntegrityBreakdownRow, type StoredReviewAction } from './integrity';
import { addDays, freeHoursForDay, mondayOf, roundHours, type DayBlockInput } from './matrix';
import { calendarDate, matrixQuerySchema } from './schemas';

/**
 * Reports and exports (master spec section 10, ADR-019). Reports read the operational tables live, with
 * date filters; there is no rollup table yet. The numbers are worked out by the pure functions below, so
 * the screen preview, the CSV and the Excel file always agree.
 */

export const REPORT_KEYS = [
  'employee-progress',
  'bench-utilization',
  'course-effectiveness',
  'certificate-register',
  'audit-log',
  'integrity-review',
  'activity',
] as const;
export type ReportKey = (typeof REPORT_KEYS)[number];

/** Exports that are not a tab on the Reports page: the Weekly Matrix "current view" export. */
export const EXPORT_KEYS = [...REPORT_KEYS, 'weekly-matrix'] as const;
export type ExportKey = (typeof EXPORT_KEYS)[number];

export const REPORT_TITLES: Record<ExportKey, string> = {
  'employee-progress': 'Employee progress',
  'bench-utilization': 'Bench utilization',
  'course-effectiveness': 'Course effectiveness',
  'certificate-register': 'Certificate register',
  'audit-log': 'Audit log',
  'integrity-review': 'Integrity review',
  activity: 'Activity over time',
  'weekly-matrix': 'Weekly Matrix',
};

export const EXPORT_FORMATS = ['csv', 'xlsx', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** The most rows one download may hold. Larger exports are refused with a message to narrow the filters. */
export const EXPORT_ROW_LIMIT = 50_000;
/** The most rows one PDF may hold (ADR-028): a PDF is drawn page by page and is meant for reading or printing. */
export const PDF_ROW_LIMIT = 5_000;
/** A PDF table with more columns than this is drawn on landscape pages. */
export const PDF_PORTRAIT_MAX_COLUMNS = 6;
/** Rows shown in the on-screen preview. */
export const PREVIEW_ROW_LIMIT = 50;
/** Longest date range one report may cover. */
export const MAX_REPORT_DAYS = 366;

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));
const optionalUuid = z
  .union([z.string().uuid(), z.literal('')])
  .optional()
  .transform((v) => (v ? v : undefined));
const optionalDate = z
  .union([calendarDate, z.literal('')])
  .optional()
  .transform((v) => (v ? v : undefined));

function daysInRange(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** Checks an optional or required date range: from is not after to, and the range is at most MAX_REPORT_DAYS. */
function rangeIssue(from: string | undefined, to: string | undefined): string | null {
  if (from && to && from > to) return 'The start date must be on or before the end date.';
  if (from && to && daysInRange(from, to) > MAX_REPORT_DAYS) return `Choose a range of at most ${MAX_REPORT_DAYS} days.`;
  return null;
}

/** Filters on the people in a report (Weekly Matrix filters plus department). */
const peopleFilters = {
  stack: optionalText(120),
  departmentId: optionalUuid,
  managerId: optionalUuid,
};

export const PROGRESS_STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'PASSED', 'FAILED', 'OVERDUE'] as const;
export type ProgressStatusFilter = (typeof PROGRESS_STATUSES)[number];

/** Enrollment statuses as reports show them, plus "Overdue" (due date passed, not passed yet). */
export const PROGRESS_STATUS_LABELS: Record<string, string> = {
  NOT_STARTED: 'Not started',
  IN_PROGRESS: 'In progress',
  PASSED: 'Passed',
  FAILED: 'Failed',
  LOCKED: 'Locked',
  EXPIRED: 'Expired',
  OVERDUE: 'Overdue',
};

export const RESOURCE_MODEL_LABELS: Record<string, string> = {
  DEDICATED: 'Dedicated',
  FLOATING: 'Floating',
  BENCH: 'Bench',
  UNASSIGNED: 'Unassigned',
};

export const employeeProgressQuerySchema = z
  .object({
    /** Range on the assignment due date. */
    dueFrom: optionalDate,
    dueTo: optionalDate,
    ...peopleFilters,
    status: z
      .union([z.enum(PROGRESS_STATUSES), z.literal('')])
      .optional()
      .transform((v) => (v ? v : undefined)),
  })
  .superRefine((v, ctx) => {
    const issue = rangeIssue(v.dueFrom, v.dueTo);
    if (issue) ctx.addIssue({ code: 'custom', message: issue, path: ['dueTo'] });
  });
export type EmployeeProgressQuery = z.infer<typeof employeeProgressQuerySchema>;

const flag = z
  .union([z.boolean(), z.enum(['true', 'false', ''])])
  .optional()
  .transform((v) => v === true || v === 'true');

export const benchUtilizationQuerySchema = z
  .object({
    from: calendarDate,
    to: calendarDate,
    ...peopleFilters,
    /** Only people with bench time and no training booked in the range. */
    onlyUnassigned: flag,
  })
  .superRefine((v, ctx) => {
    const issue = rangeIssue(v.from, v.to);
    if (issue) ctx.addIssue({ code: 'custom', message: issue, path: ['to'] });
  });
export type BenchUtilizationQuery = z.infer<typeof benchUtilizationQuerySchema>;

export const courseEffectivenessQuerySchema = z
  .object({
    /** Range on the assignment start date. */
    from: optionalDate,
    to: optionalDate,
    ...peopleFilters,
    courseId: optionalUuid,
  })
  .superRefine((v, ctx) => {
    const issue = rangeIssue(v.from, v.to);
    if (issue) ctx.addIssue({ code: 'custom', message: issue, path: ['to'] });
  });
export type CourseEffectivenessQuery = z.infer<typeof courseEffectivenessQuerySchema>;

/** Register statuses plus "Expiring soon" (valid, but expiring within the chosen number of days). */
export const REGISTER_REPORT_STATUSES = [...CERTIFICATE_STATUSES, 'EXPIRING'] as const;
export type RegisterReportStatus = (typeof REGISTER_REPORT_STATUSES)[number];

export const REGISTER_REPORT_STATUS_LABELS: Record<RegisterReportStatus, string> = {
  VALID: 'Valid',
  EXPIRING: 'Expiring soon',
  EXPIRED: 'Expired',
  REVOKED: 'Revoked',
};

export const certificateRegisterQuerySchema = z.object({
  status: z
    .union([z.enum(REGISTER_REPORT_STATUSES), z.literal('')])
    .optional()
    .transform((v) => (v ? v : undefined)),
  expiringWithinDays: z.coerce.number().int().min(1).max(365).default(30),
  courseId: optionalUuid,
  q: optionalText(100),
});
export type CertificateRegisterQuery = z.infer<typeof certificateRegisterQuerySchema>;

export const auditLogReportQuerySchema = z
  .object({
    actorId: optionalUuid,
    action: optionalText(100),
    resourceType: optionalText(60),
    resourceId: optionalText(64),
    from: optionalDate,
    to: optionalDate,
  })
  .superRefine((v, ctx) => {
    if (v.from && v.to && v.from > v.to) ctx.addIssue({ code: 'custom', message: 'The start date must be on or before the end date.', path: ['to'] });
  });
export type AuditLogReportQuery = z.infer<typeof auditLogReportQuerySchema>;

export const INTEGRITY_REPORT_VERDICTS = ['REVIEW', 'INVALID'] as const;
export const INTEGRITY_VERDICT_LABELS: Record<string, string> = { CLEAN: 'Clean', REVIEW: 'Review', INVALID: 'Invalid' };

/** Review outcomes as the integrity report shows them: the decision in force, or "Waiting" without one. */
export const REVIEW_OUTCOMES = ['WAITING', 'APPROVE_PASS', 'CONFIRM_FAIL', 'VOID', 'GRADE', 'RETURN'] as const;
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];
export const REVIEW_OUTCOME_LABELS: Record<ReviewOutcome, string> = {
  WAITING: 'Waiting for a decision',
  APPROVE_PASS: REVIEW_ACTION_LABELS.APPROVE_PASS,
  CONFIRM_FAIL: REVIEW_ACTION_LABELS.CONFIRM_FAIL,
  VOID: REVIEW_ACTION_LABELS.VOID,
  GRADE: REVIEW_ACTION_LABELS.GRADE,
  RETURN: REVIEW_ACTION_LABELS.RETURN,
};
export const REVIEWER_ROLE_LABELS: Record<string, string> = { MANAGER: 'Manager', LND: 'L&D' };

export const integrityReviewQuerySchema = z
  .object({
    /** Range on the date the attempt was handed in. */
    from: calendarDate,
    to: calendarDate,
    ...peopleFilters,
    courseId: optionalUuid,
    verdict: z
      .union([z.enum(INTEGRITY_REPORT_VERDICTS), z.literal('')])
      .optional()
      .transform((v) => (v ? v : undefined)),
    outcome: z
      .union([z.enum(REVIEW_OUTCOMES), z.literal('')])
      .optional()
      .transform((v) => (v ? v : undefined)),
  })
  .superRefine((v, ctx) => {
    const issue = rangeIssue(v.from, v.to);
    if (issue) ctx.addIssue({ code: 'custom', message: issue, path: ['to'] });
  });
export type IntegrityReviewQuery = z.infer<typeof integrityReviewQuerySchema>;

export const ACTIVITY_GROUPINGS = ['day', 'week', 'month'] as const;
export type ActivityGrouping = (typeof ACTIVITY_GROUPINGS)[number];
export const ACTIVITY_GROUPING_LABELS: Record<ActivityGrouping, string> = { day: 'Day', week: 'Week', month: 'Month' };

export const activityQuerySchema = z
  .object({
    from: calendarDate,
    to: calendarDate,
    groupBy: z
      .union([z.enum(ACTIVITY_GROUPINGS), z.literal('')])
      .optional()
      .transform((v): ActivityGrouping => (v ? v : 'week')),
    ...peopleFilters,
    courseId: optionalUuid,
  })
  .superRefine((v, ctx) => {
    const issue = rangeIssue(v.from, v.to);
    if (issue) ctx.addIssue({ code: 'custom', message: issue, path: ['to'] });
  });
export type ActivityQuery = z.infer<typeof activityQuerySchema>;

/** The Weekly Matrix export takes the same filters as the matrix screen. */
export const weeklyMatrixExportQuerySchema = matrixQuerySchema;

export const REPORT_QUERY_SCHEMAS = {
  'employee-progress': employeeProgressQuerySchema,
  'bench-utilization': benchUtilizationQuerySchema,
  'course-effectiveness': courseEffectivenessQuerySchema,
  'certificate-register': certificateRegisterQuerySchema,
  'audit-log': auditLogReportQuerySchema,
  'integrity-review': integrityReviewQuerySchema,
  activity: activityQuerySchema,
  'weekly-matrix': weeklyMatrixExportQuerySchema,
} as const satisfies Record<ExportKey, z.ZodTypeAny>;

export const exportFormatSchema = z.object({ format: z.enum(EXPORT_FORMATS) });

// ---------- Response types ----------

/** How a column is shown: hours and percentages are numbers; dates are YYYY-MM-DD, times are ISO in UTC. */
export type ReportColumnKind = 'text' | 'number' | 'hours' | 'percent' | 'date' | 'datetime';

export interface ReportColumn {
  key: string;
  label: string;
  kind: ReportColumnKind;
  /**
   * Shown in the PDF. When no column of a report is marked, the PDF shows every column; otherwise only the
   * marked ones, and the PDF says that the full set is in the CSV and Excel files (ADR-028).
   */
  pdf?: boolean;
}

export type ReportCell = string | number | null;
export type ReportRow = Record<string, ReportCell>;

export interface ReportFilterOptions {
  stacks: string[];
  departments: { id: string; name: string }[];
  managers: { id: string; fullName: string }[];
  courses: { id: string; title: string }[];
}

export interface ReportPreview {
  report: ReportKey;
  title: string;
  columns: ReportColumn[];
  /** The first PREVIEW_ROW_LIMIT rows. */
  rows: ReportRow[];
  /** All rows matching the filters. */
  total: number;
  /** How the numbers are worked out, shown under the table and on the Excel Summary sheet. */
  help: string[];
  options: ReportFilterOptions;
  /** Bench utilization: people with bench time and nothing assigned in the range. */
  unassigned?: { id: string; fullName: string; stack: string | null; benchHours: number }[];
}

// ---------- Pure rules ----------

/** Whole days past the due date; 0 when not due yet, passed, or without a due date. */
export function daysOverdue(dueDate: string | null, today: string, status: string): number {
  if (!dueDate || status === 'PASSED' || dueDate >= today) return 0;
  return daysInRange(dueDate, today) - 1;
}

/** Percentage rounded to one decimal; null when there is nothing to divide by. */
export function percent(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 1000) / 10;
}

export interface BenchDayInput {
  capacityHours: number;
  blocks: readonly (DayBlockInput & { completed?: boolean })[];
}

export interface BenchFigures {
  capacityHours: number;
  projectHours: number;
  /** Working hours not taken by project work: the time training may use (ADR-009). */
  benchAvailableHours: number;
  trainingScheduledHours: number;
  trainingCompletedHours: number;
  /** Bench time left with nothing booked. */
  benchUnusedHours: number;
  /** Scheduled training as a share of bench time available, at most 100. Null without bench time. */
  utilizationPct: number | null;
}

/**
 * Bench utilization over a range of days (ADR-019). Bench available on a day is the matrix's free time
 * counting project work only; training booked beyond it (a later project, "Over by Xh") does not raise
 * utilization above 100%.
 */
export function benchFigures(days: readonly BenchDayInput[]): BenchFigures {
  let capacity = 0;
  let project = 0;
  let available = 0;
  let scheduled = 0;
  let completed = 0;
  let unused = 0;
  for (const d of days) {
    const projects = d.blocks.filter((b) => b.kind === 'PROJECT');
    const learning = d.blocks.filter((b) => b.kind === 'LEARNING');
    capacity += d.capacityHours;
    project += projects.reduce((s, b) => s + b.hours, 0);
    available += freeHoursForDay(d.capacityHours, projects);
    scheduled += learning.reduce((s, b) => s + b.hours, 0);
    completed += learning.filter((b) => b.completed).reduce((s, b) => s + b.hours, 0);
    unused += freeHoursForDay(d.capacityHours, d.blocks);
  }
  const pct = percent(Math.min(scheduled, available), available);
  return {
    capacityHours: roundHours(capacity),
    projectHours: roundHours(project),
    benchAvailableHours: roundHours(available),
    trainingScheduledHours: roundHours(scheduled),
    trainingCompletedHours: roundHours(completed),
    benchUnusedHours: roundHours(unused),
    utilizationPct: pct,
  };
}

export interface EnrollmentOutcome {
  status: string;
  started: boolean;
  /** Attempts that count against the limit (not voided), in order. */
  attempts: readonly { number: number; status: string; score: number | null }[];
}

export interface CourseStats {
  enrollments: number;
  started: number;
  completed: number;
  completionRatePct: number | null;
  averageAttempts: number | null;
  firstAttemptPassRatePct: number | null;
  averageBestScore: number | null;
}

/**
 * Course effectiveness (spec 10.2 #4). Completed means passed. Average attempts counts only enrollments
 * with at least one attempt; the first-attempt pass rate only enrollments whose first attempt is finished.
 */
export function courseStats(rows: readonly EnrollmentOutcome[]): CourseStats {
  const enrollments = rows.length;
  const started = rows.filter((r) => r.started || r.status !== 'NOT_STARTED' || r.attempts.length > 0).length;
  const completed = rows.filter((r) => r.status === 'PASSED').length;
  const withAttempts = rows.filter((r) => r.attempts.length > 0);
  const firsts = rows.flatMap((r) => {
    const first = r.attempts.find((a) => a.number === Math.min(...r.attempts.map((x) => x.number)));
    return first && (first.status === 'PASSED' || first.status === 'FAILED') ? [first] : [];
  });
  const best = rows.flatMap((r) => {
    const scores = r.attempts.flatMap((a) => (a.score == null ? [] : [a.score]));
    return scores.length ? [Math.max(...scores)] : [];
  });
  const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 10) / 10 : null);
  return {
    enrollments,
    started,
    completed,
    completionRatePct: percent(completed, enrollments),
    averageAttempts: avg(withAttempts.map((r) => r.attempts.length)),
    firstAttemptPassRatePct: percent(firsts.filter((a) => a.status === 'PASSED').length, firsts.length),
    averageBestScore: avg(best),
  };
}

// ---------- Integrity review, activity and time spent (ADR-028) ----------

/**
 * Seconds a person spent on one attempt, where it is measured: SCORM courses report their own time
 * (`total_seconds`, none when 0); tests count from the start to the hand-in. Homework is open for days
 * while people work elsewhere, so it is not measured; neither is an attempt that was never handed in.
 */
export function measuredSeconds(a: { moduleType: string; startedAt: Date | string; submittedAt: Date | string | null; scormSeconds: number | null }): number | null {
  if (a.moduleType === 'SCORM_2004' || a.moduleType === 'SCORM_12') return a.scormSeconds && a.scormSeconds > 0 ? a.scormSeconds : null;
  if (a.moduleType === 'HOMEWORK_HELPER' || !a.submittedAt) return null;
  const seconds = (new Date(a.submittedAt).getTime() - new Date(a.startedAt).getTime()) / 1000;
  return Number.isFinite(seconds) ? Math.max(0, seconds) : null;
}

/** Seconds as hours, rounded to two decimals (15 minutes = 0.25). */
export const secondsToHours = (seconds: number): number => roundHours(seconds / 3600);

export interface CourseTimeAndIntegrity {
  /** Average of each person's measured time on the course, in hours; null when nothing was measured. */
  averageTimeSpentHours: number | null;
  /** Proctored attempts with a verdict. */
  proctoredAttempts: number;
  /** REVIEW or INVALID ÷ proctored attempts, in percent; null without proctored attempts. */
  integrityFlagRatePct: number | null;
}

/**
 * Course effectiveness, time and integrity (ADR-028). Time spent is summed per enrollment over its
 * measured attempts, then averaged over enrollments with any measured time. The flag rate counts every
 * scored proctored attempt, including voided and given-back ones.
 */
export function courseTimeAndIntegrity(attempts: readonly { enrollmentId: string; seconds: number | null; verdict: string | null }[]): CourseTimeAndIntegrity {
  const perEnrollment = new Map<string, number>();
  for (const a of attempts) if (a.seconds != null) perEnrollment.set(a.enrollmentId, (perEnrollment.get(a.enrollmentId) ?? 0) + a.seconds);
  const totals = [...perEnrollment.values()];
  const proctored = attempts.filter((a) => a.verdict != null);
  const flagged = proctored.filter((a) => a.verdict === 'REVIEW' || a.verdict === 'INVALID');
  return {
    averageTimeSpentHours: totals.length ? secondsToHours(totals.reduce((s, x) => s + x, 0) / totals.length) : null,
    proctoredAttempts: proctored.length,
    integrityFlagRatePct: percent(flagged.length, proctored.length),
  };
}

/** The review decision in force: the latest one that is not a note (ADR-024). Decisions oldest first. */
export function currentDecision<T extends { action: string }>(decisions: readonly T[]): T | null {
  for (let i = decisions.length - 1; i >= 0; i--) if (decisions[i]!.action !== 'NOTE') return decisions[i]!;
  return null;
}

export function reviewOutcome(decision: { action: string } | null): ReviewOutcome {
  return decision ? (decision.action as Exclude<StoredReviewAction, 'NOTE'>) : 'WAITING';
}

/**
 * The main reasons an attempt was flagged, in plain words: the rules that took the most points (ties:
 * more events first), at most `limit`. Time away is shown in seconds, other rules with their count.
 */
export function mainIntegrityReasons(breakdown: readonly IntegrityBreakdownRow[], limit = 3): string[] {
  const scored = breakdown.filter((r) => r.pointsLost > 0);
  const rows = scored.length ? scored : breakdown.filter((r) => r.count > 0);
  return [...rows]
    .sort((a, b) => b.pointsLost - a.pointsLost || b.count - a.count)
    .slice(0, limit)
    .map((r) => {
      const label = INTEGRITY_EVENT_LABELS[r.rule as keyof typeof INTEGRITY_EVENT_LABELS] ?? r.label;
      return r.rule === 'TAB_AWAY_TOTAL_SECONDS' ? `${label} (${r.count} s)` : `${label} (${r.count}×)`;
    });
}

/** "Review 3, Invalid 1": counts in the order of `order`, leaving out zeros; "none" when empty. */
export function countSummary(values: readonly string[], order: readonly string[], labels: Record<string, string>): string {
  const parts = order.flatMap((k) => {
    const n = values.filter((v) => v === k).length;
    return n ? [`${labels[k] ?? k} ${n}`] : [];
  });
  return parts.length ? parts.join(', ') : 'none';
}

export interface ActivityPeriod {
  /** First and last day of the period inside the report range. */
  from: string;
  to: string;
  label: string;
}

const MONTH_LABEL = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The first day of the period a date falls in: the day, its Monday, or the first of its month. */
export function periodStart(date: string, grouping: ActivityGrouping): string {
  if (grouping === 'week') return mondayOf(date);
  if (grouping === 'month') return `${date.slice(0, 7)}-01`;
  return date;
}

/** Every period from `from` to `to`, clipped to the range: "2026-12-14", "Week of 2026-12-14", "December 2026". */
export function activityPeriods(from: string, to: string, grouping: ActivityGrouping): ActivityPeriod[] {
  const out: ActivityPeriod[] = [];
  let start = periodStart(from, grouping);
  while (start <= to) {
    const next =
      grouping === 'day'
        ? addDays(start, 1)
        : grouping === 'week'
          ? addDays(start, 7)
          : `${Number(start.slice(0, 4)) + (start.slice(5, 7) === '12' ? 1 : 0)}-${String((Number(start.slice(5, 7)) % 12) + 1).padStart(2, '0')}-01`;
    const pFrom = start < from ? from : start;
    const last = addDays(next, -1);
    const pTo = last > to ? to : last;
    const label = grouping === 'day' ? start : grouping === 'week' ? `Week of ${start}` : MONTH_LABEL.format(new Date(`${start}T00:00:00Z`));
    out.push({ from: pFrom, to: pTo, label });
    start = next;
  }
  return out;
}

/** The columns a PDF shows (ADR-028): the marked ones, or all when none is marked; landscape when wide. */
export function pdfLayout(columns: readonly ReportColumn[]): { columns: ReportColumn[]; landscape: boolean; omitted: number } {
  const marked = columns.filter((c) => c.pdf);
  const shown = marked.length ? marked : [...columns];
  return { columns: shown, landscape: shown.length > PDF_PORTRAIT_MAX_COLUMNS, omitted: columns.length - shown.length };
}

/** `employee-progress-2026-12-14-to-2026-12-18.csv`; `audit-log-all-dates-2026-12-18.xlsx` without a range. */
export function exportFileName(report: ExportKey, format: ExportFormat, range: { from?: string; to?: string }, today: string): string {
  let span: string;
  if (range.from && range.to) span = `${range.from}-to-${range.to}`;
  else if (range.from) span = `from-${range.from}`;
  else if (range.to) span = `to-${range.to}`;
  else span = `as-of-${today}`;
  return `${report}-${span}.${format}`;
}

/** The Monday-to-Friday week containing `date`, as a report range. */
export function weekRange(monday: string): { from: string; to: string } {
  return { from: monday, to: addDays(monday, 4) };
}
