import { Inject, Injectable } from '@nestjs/common';
import {
  activityPeriods,
  addDays,
  benchFigures,
  CERTIFICATE_STATUS_LABELS,
  countSummary,
  courseStats,
  courseTimeAndIntegrity,
  currentDecision,
  INTEGRITY_EVENTS,
  INTEGRITY_REPORT_VERDICTS,
  INTEGRITY_VERDICT_LABELS,
  mainIntegrityReasons,
  measuredSeconds,
  parseIntegrityRules,
  DEFAULT_INTEGRITY_RULES,
  PDF_ROW_LIMIT,
  ACTIVITY_GROUPING_LABELS,
  REVIEW_OUTCOME_LABELS,
  REVIEW_OUTCOMES,
  REVIEWER_ROLE_LABELS,
  reviewOutcome,
  scoreIntegrity,
  secondsToHours,
  workingDaysWaited,
  type ActivityQuery,
  type IntegrityReviewQuery,
  daysOverdue,
  EXPORT_ROW_LIMIT,
  exportFileName,
  formatHours,
  MODULE_TYPE_LABELS,
  PROGRESS_STATUS_LABELS,
  REGISTER_REPORT_STATUS_LABELS,
  REPORT_QUERY_SCHEMAS,
  REPORT_TITLES,
  RESOURCE_MODEL_LABELS,
  weekRange,
  workingDaysBetween,
  type AuditLogReportQuery,
  type BenchUtilizationQuery,
  type CertificateRegisterQuery,
  type CourseEffectivenessQuery,
  type EmployeeProgressQuery,
  type ExportFormat,
  type ExportKey,
  type MatrixQuery,
  type ModuleTypeCode,
  type ReportColumn,
  type ReportFilterOptions,
  type ReportPreview,
  type ReportRow,
} from '@skillforge/shared';
import { sql } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { REPORT_EXPORT_AUDIT_ACTION } from '../../common/export-audit';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { parse } from '../../common/zod';
import { DB } from '../../db/database';
import { AUDIT_LOG_COLUMNS, auditLogQuery } from '../audit/audit-log.service';
import { WorkPatternService } from '../calendar/work-pattern.service';
import { CertificateService } from '../certificates/certificate.service';
import { ScopeService } from '../iam/scope.service';
import { LEARNER_ATTEMPT_STATUSES } from '../learning/attempt-count';
import { MatrixPeopleFilter } from '../matrix/matrix-people-filter';
import { listedOnMatrix } from '../matrix/matrix-listing';
import { MatrixService } from '../matrix/matrix.service';
import { companyDateOf, companyDayStart, companyTimeZone, companyToday } from '../../common/company-time';

// Attempts counted below follow the one "attempts used" rule (learning/attempt-count.ts).
const NO_TEST_TYPES: readonly string[] = ['FLASHCARDS', 'GUIDED_LEARNING'];

/** One report, filtered and scoped, ready to preview or export. */
export interface ReportRun {
  key: ExportKey;
  title: string;
  columns: ReportColumn[];
  /** Rows matching the filters. */
  total: number;
  /** Rows in order; `limit` for a preview. Without a limit large reports stream from the database. */
  rows(limit?: number): AsyncIterable<ReportRow>;
  help: string[];
  /** The filters as people read them, for the Excel Summary sheet. */
  filterLabels: { label: string; value: string }[];
  /** The parsed filters, for the audit entry. */
  filters: Record<string, unknown>;
  range: { from?: string; to?: string };
  options: ReportFilterOptions;
  unassigned?: ReportPreview['unassigned'];
}

const EMPTY_OPTIONS: ReportFilterOptions = { stacks: [], departments: [], managers: [], courses: [] };

async function* fromArray<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

const col = (key: string, label: string, kind: ReportColumn['kind'] = 'text'): ReportColumn => ({ key, label, kind });
/** A column the PDF shows too (ADR-028). Reports with six columns or fewer need no marks. */
const pdf = (c: ReportColumn): ReportColumn => ({ ...c, pdf: true });
const isoOrNull = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
/** The company date (ADR-030) of a stored UTC timestamp, or null. */
const dateIn = (zone: string) => (d: Date | string | null) => (d ? companyDateOf(d, zone) : null);

/**
 * Reports and exports (master spec 10, ADR-019). Live queries on the operational tables. Managers see
 * their team only (as on the Weekly Matrix); L&D Admins, Super Admins and Auditors see everyone.
 */
@Injectable()
export class ReportsService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    private readonly matrix: MatrixService,
    private readonly matrixPeople: MatrixPeopleFilter,
    private readonly patterns: WorkPatternService,
    private readonly certificates: CertificateService,
  ) {}

  async preview(actor: Actor, key: ExportKey, raw: unknown, limit: number): Promise<ReportPreview> {
    if (key === 'weekly-matrix') throw AppError.notFound('Report');
    const run = await this.run(actor, key, raw);
    const rows: ReportRow[] = [];
    for await (const r of run.rows(limit)) rows.push(r);
    return {
      report: key,
      title: run.title,
      columns: run.columns,
      rows,
      total: run.total,
      help: run.help,
      options: run.options,
      ...(run.unassigned ? { unassigned: run.unassigned } : {}),
    };
  }

  /** Checks the row limit and writes the audit entry (no row data), before the file is streamed. */
  /** `today` defaults to today in the company time zone (ADR-030). */
  async startExport(actor: Actor, meta: RequestMeta, key: ExportKey, raw: unknown, format: ExportFormat, today?: string) {
    today ??= await companyToday(this.db, actor.tenantId);
    const run = await this.run(actor, key, raw, today);
    if (format === 'pdf' && run.total > PDF_ROW_LIMIT) {
      throw AppError.unprocessable(
        'EXPORT_TOO_LARGE',
        `This report has ${run.total.toLocaleString('en-US')} rows. A PDF can hold at most ${PDF_ROW_LIMIT.toLocaleString('en-US')}. Download CSV or Excel instead, or narrow the dates or filters.`,
        { rows: run.total, limit: PDF_ROW_LIMIT, format },
      );
    }
    if (run.total > EXPORT_ROW_LIMIT) {
      throw AppError.unprocessable(
        'EXPORT_TOO_LARGE',
        `This export has ${run.total.toLocaleString('en-US')} rows. One file can hold at most ${EXPORT_ROW_LIMIT.toLocaleString('en-US')}. Narrow the dates or filters and try again.`,
        { rows: run.total, limit: EXPORT_ROW_LIMIT },
      );
    }
    await this.uow.run(toUowActor(actor), meta, (ctx) =>
      ctx.audit({
        action: REPORT_EXPORT_AUDIT_ACTION,
        resourceType: 'report',
        resourceId: key,
        details: { report: key, title: run.title, format, filters: run.filters, rowCount: run.total },
      }),
    );
    const me = await this.db.selectFrom('users').select('full_name').where('id', '=', actor.userId).executeTakeFirst();
    const runBy = me?.full_name ? `${me.full_name} (${actor.email})` : actor.email;
    return { run, filename: exportFileName(key, format, run.range, today), runBy };
  }

  async run(actor: Actor, key: ExportKey, raw: unknown, today?: string): Promise<ReportRun> {
    today ??= await companyToday(this.db, actor.tenantId);
    switch (key) {
      case 'employee-progress':
        return this.employeeProgress(actor, parse(REPORT_QUERY_SCHEMAS[key], raw), today);
      case 'bench-utilization':
        return this.benchUtilization(actor, parse(REPORT_QUERY_SCHEMAS[key], raw));
      case 'course-effectiveness':
        return this.courseEffectiveness(actor, parse(REPORT_QUERY_SCHEMAS[key], raw));
      case 'certificate-register':
        return this.certificateRegister(actor, parse(REPORT_QUERY_SCHEMAS[key], raw));
      case 'audit-log':
        return this.auditLog(actor, parse(REPORT_QUERY_SCHEMAS[key], raw));
      case 'integrity-review':
        return this.integrityReview(actor, parse(REPORT_QUERY_SCHEMAS[key], raw));
      case 'activity':
        return this.activity(actor, parse(REPORT_QUERY_SCHEMAS[key], raw));
      case 'weekly-matrix':
        return this.weeklyMatrix(actor, parse(REPORT_QUERY_SCHEMAS[key], raw), today);
    }
  }

  // ---------- People in scope ----------

  /**
   * The people a report covers: everyone for tenant-wide roles; for anyone else the people in their scope
   * except themselves, as on the Weekly Matrix. With `matrixDays`, only people on the matrix on those days. Filter options come from everyone in scope.
   */
  private async people(actor: Actor, f: { stack?: string; departmentId?: string; managerId?: string }, matrixDays?: string[]) {
    const visibility = await this.scope.visibility(actor);
    let base = this.db
      .selectFrom('users as u')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .leftJoin('departments as d', 'd.id', 'u.department_id')
      .where('u.tenant_id', '=', actor.tenantId)
      .where('u.deleted_at', 'is', null);
    if (matrixDays) base = base.where('u.status', '=', 'ACTIVE').where(listedOnMatrix(actor.tenantId, matrixDays));
    if (!visibility.all) {
      const ids = visibility.userIds.filter((id) => id !== actor.userId);
      base = ids.length > 0 ? base.where('u.id', 'in', ids) : base.where(sql<boolean>`1 = 0`);
    }
    const all = await base
      .select(['u.tech_stack as stack', 'm.id as managerId', 'm.full_name as managerName', 'd.id as departmentId', 'd.name as departmentName'])
      .execute();
    const managers = new Map<string, string>();
    const departments = new Map<string, string>();
    for (const o of all) {
      if (o.managerId && o.managerName) managers.set(o.managerId, o.managerName);
      if (o.departmentId && o.departmentName) departments.set(o.departmentId, o.departmentName);
    }
    const options: ReportFilterOptions = {
      stacks: [...new Set(all.map((o) => o.stack).filter((s): s is string => !!s))].sort(),
      managers: [...managers].map(([id, fullName]) => ({ id, fullName })).sort((a, b) => a.fullName.localeCompare(b.fullName)),
      departments: [...departments].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      courses: [],
    };
    let filtered = base;
    if (f.stack) filtered = filtered.where('u.tech_stack', '=', f.stack);
    if (f.departmentId) filtered = filtered.where('u.department_id', '=', f.departmentId);
    if (f.managerId) filtered = filtered.where('u.manager_id', '=', f.managerId);
    const labels: { label: string; value: string }[] = [];
    if (f.stack) labels.push({ label: 'Tech stack', value: f.stack });
    if (f.departmentId) labels.push({ label: 'Department', value: departments.get(f.departmentId) ?? 'Not in your scope' });
    if (f.managerId) labels.push({ label: 'Manager', value: managers.get(f.managerId) ?? 'Not in your scope' });
    return { filtered, options, labels };
  }

  private async courseOptions(tenantId: string) {
    return this.db
      .selectFrom('courses')
      .select(['id', 'title'])
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('title')
      .execute();
  }

  // ---------- Employee progress ----------

  private async employeeProgress(actor: Actor, q: EmployeeProgressQuery, today: string): Promise<ReportRun> {
    const people = await this.people(actor, q);
    let base = this.db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .leftJoin('departments as d', 'd.id', 'u.department_id')
      .innerJoin('bundles as b', 'b.id', 'a.bundle_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .innerJoin('course_versions as cv', 'cv.id', 'e.course_version_id')
      .leftJoin(
        (eb) =>
          eb
            .selectFrom('attempts as t')
            .select((s) => ['t.enrollment_id', s.fn.countAll<number>().as('used'), s.fn.max('t.score').as('best')])
            .where('t.status', 'in', [...LEARNER_ATTEMPT_STATUSES])
            .where('t.attempt_given_back', '=', 0)
            .groupBy('t.enrollment_id')
            .as('att'),
        (j) => j.onRef('att.enrollment_id', '=', 'e.id'),
      )
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('a.status', '<>', 'CANCELLED')
      .where('a.assignee_id', 'in', people.filtered.select('u.id'));
    if (q.dueFrom) base = base.where('a.due_date', '>=', q.dueFrom);
    if (q.dueTo) base = base.where('a.due_date', '<=', q.dueTo);
    if (q.status === 'OVERDUE') base = base.where('a.due_date', '<', today).where('e.status', '<>', 'PASSED');
    else if (q.status) base = base.where('e.status', '=', q.status);

    const count = await base.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirst();
    const select = base
      .select([
        'e.id',
        'u.full_name',
        'u.employee_code',
        'd.name as department',
        'u.tech_stack',
        'm.full_name as manager',
        'b.title as bundle',
        'c.title as course',
        'cv.module_type',
        'e.status',
        'e.progress_pct',
        'att.best',
        'att.used',
        'e.allowed_attempts',
        'a.due_date',
        'e.completion_source',
      ])
      .orderBy('u.full_name')
      .orderBy('a.due_date')
      .orderBy('c.title')
      .orderBy('e.id');
    type Row = Awaited<ReturnType<typeof select.execute>>[number];
    const toRow = (r: Row): ReportRow => {
      const used = Number(r.used ?? 0);
      const noTest = NO_TEST_TYPES.includes(r.module_type) && used === 0;
      return {
        employee: r.full_name,
        employeeCode: r.employee_code,
        department: r.department,
        stack: r.tech_stack,
        manager: r.manager,
        bundle: r.bundle,
        course: r.course,
        courseType: MODULE_TYPE_LABELS[r.module_type as ModuleTypeCode] ?? r.module_type,
        status: PROGRESS_STATUS_LABELS[r.status] ?? r.status,
        progressPct: Number(r.progress_pct),
        bestScore: r.best == null ? null : Number(r.best),
        attemptsUsed: noTest ? null : used,
        attemptsAllowed: noTest ? null : r.allowed_attempts == null ? 'Unlimited' : String(r.allowed_attempts),
        dueDate: r.due_date,
        daysOverdue: daysOverdue(r.due_date, today, r.status),
        completedByHand: r.completion_source === 'MANUAL' ? 'Yes' : null,
      };
    };

    const labels = [...people.labels];
    if (q.dueFrom || q.dueTo) labels.unshift({ label: 'Due date', value: `${q.dueFrom ?? 'any'} to ${q.dueTo ?? 'any'}` });
    if (q.status) labels.push({ label: 'Status', value: PROGRESS_STATUS_LABELS[q.status] ?? q.status });
    return {
      key: 'employee-progress',
      title: REPORT_TITLES['employee-progress'],
      columns: [
        pdf(col('employee', 'Employee')),
        col('employeeCode', 'Employee code'),
        col('department', 'Department'),
        col('stack', 'Tech stack'),
        col('manager', 'Manager'),
        col('bundle', 'Bundle'),
        pdf(col('course', 'Course')),
        col('courseType', 'Course type'),
        pdf(col('status', 'Status')),
        pdf(col('progressPct', 'Progress %', 'percent')),
        pdf(col('bestScore', 'Best score %', 'percent')),
        pdf(col('attemptsUsed', 'Attempts used', 'number')),
        col('attemptsAllowed', 'Attempts allowed'),
        pdf(col('dueDate', 'Due date', 'date')),
        pdf(col('daysOverdue', 'Days overdue', 'number')),
        pdf(col('completedByHand', 'Completed by hand')),
      ],
      total: Number(count?.n ?? 0),
      rows: (limit) =>
        limit !== undefined
          ? (async function* () {
              for (const r of await select.limit(limit).execute()) yield toRow(r);
            })()
          : (async function* () {
              for await (const r of select.stream(500)) yield toRow(r);
            })(),
      help: [
        'One row for each employee and course they are assigned. Cancelled assignments are left out.',
        'Best score is the highest score of any attempt that counts; attempts used counts every attempt started, except voided ones.',
        'Attempts are left blank for Flashcards and Guided Learning, which have no test.',
        'Days overdue counts calendar days after the due date for courses not passed yet.',
        'Completed by hand = Yes when an L&D Admin marked the course complete on the Assignments page, rather than the employee passing it.',
      ],
      filterLabels: labels,
      filters: q,
      range: { from: q.dueFrom, to: q.dueTo },
      options: people.options,
    };
  }

  // ---------- Bench utilization ----------

  private async benchUtilization(actor: Actor, q: BenchUtilizationQuery): Promise<ReportRun> {
    const days = workingDaysBetween(q.from, q.to);
    const people = await this.people(actor, q, days);
    const users = await people.filtered
      .select(['u.id', 'u.full_name', 'u.tech_stack', 'u.resource_model', 'm.full_name as manager'])
      .orderBy('u.full_name')
      .execute();
    const ids = users.map((u) => u.id);
    const [capacity, blocks] = await Promise.all([this.patterns.capacityMap(actor.tenantId, ids, days), this.matrix.dayBlocks(actor.tenantId, ids, q.from, q.to)]);

    const all = users.map((u) => {
      const f = benchFigures(days.map((date) => ({ capacityHours: capacity.get(u.id)?.get(date) ?? 0, blocks: blocks.get(`${u.id}|${date}`) ?? [] })));
      const nothingAssigned = f.benchAvailableHours > 0 && f.trainingScheduledHours === 0;
      return { u, f, nothingAssigned };
    });
    const unassigned = all
      .filter((x) => x.nothingAssigned)
      .map((x) => ({ id: x.u.id, fullName: x.u.full_name, stack: x.u.tech_stack, benchHours: x.f.benchAvailableHours }));
    const rows: ReportRow[] = all
      .filter((x) => !q.onlyUnassigned || x.nothingAssigned)
      .map(({ u, f, nothingAssigned }) => ({
        employee: u.full_name,
        stack: u.tech_stack,
        manager: u.manager,
        resourceModel: RESOURCE_MODEL_LABELS[u.resource_model] ?? u.resource_model,
        capacityHours: f.capacityHours,
        projectHours: f.projectHours,
        benchAvailableHours: f.benchAvailableHours,
        trainingScheduledHours: f.trainingScheduledHours,
        trainingCompletedHours: f.trainingCompletedHours,
        benchUnusedHours: f.benchUnusedHours,
        utilizationPct: f.utilizationPct,
        nothingAssigned: nothingAssigned ? 'Yes' : 'No',
      }));

    const labels = [{ label: 'Dates', value: `${q.from} to ${q.to}` }, ...people.labels];
    if (q.onlyUnassigned) labels.push({ label: 'Show', value: 'Only people with bench time and nothing assigned' });
    return {
      key: 'bench-utilization',
      title: REPORT_TITLES['bench-utilization'],
      columns: [
        pdf(col('employee', 'Employee')),
        pdf(col('stack', 'Tech stack')),
        col('manager', 'Manager'),
        col('resourceModel', 'Resource model'),
        col('capacityHours', 'Working hours', 'hours'),
        col('projectHours', 'Project hours', 'hours'),
        pdf(col('benchAvailableHours', 'Bench hours available', 'hours')),
        pdf(col('trainingScheduledHours', 'Training hours scheduled', 'hours')),
        pdf(col('trainingCompletedHours', 'Training hours completed', 'hours')),
        pdf(col('benchUnusedHours', 'Bench hours unused', 'hours')),
        pdf(col('utilizationPct', 'Utilization %', 'percent')),
        pdf(col('nothingAssigned', 'Nothing assigned')),
      ],
      total: rows.length,
      rows: (limit) => fromArray(limit === undefined ? rows : rows.slice(0, limit)),
      help: [
        'Uses the same hours as the Weekly Matrix: each working day has the employee’s working hours (8 by default), 0 on public holidays and weekends.',
        'Bench hours available = working hours minus project hours, day by day, never below 0. Training may only use this time.',
        'Training hours scheduled = hours of learning blocks booked in the range.',
        'Training hours completed = scheduled hours for courses the employee has passed, or blocks marked done. Hours for courses still in progress are not counted yet.',
        'Utilization % = training hours scheduled ÷ bench hours available, at most 100%. Blank when there was no bench time.',
        'Nothing assigned = bench time available but no training booked in the range.',
        `Covers people on the Weekly Matrix (active, with a resource model, or with a project booking or training in the range). ${days.length} working day${days.length === 1 ? '' : 's'} in the range.`,
      ],
      filterLabels: labels,
      filters: q,
      range: { from: q.from, to: q.to },
      options: people.options,
      unassigned,
    };
  }

  // ---------- Course effectiveness ----------

  private async courseEffectiveness(actor: Actor, q: CourseEffectivenessQuery): Promise<ReportRun> {
    const [people, courses] = await Promise.all([this.people(actor, q), this.courseOptions(actor.tenantId)]);
    let base = this.db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .innerJoin('course_versions as cv', 'cv.id', 'e.course_version_id')
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('a.status', '<>', 'CANCELLED')
      .where('a.assignee_id', 'in', people.filtered.select('u.id'));
    if (q.from) base = base.where('a.start_date', '>=', q.from);
    if (q.to) base = base.where('a.start_date', '<=', q.to);
    if (q.courseId) base = base.where('e.course_id', '=', q.courseId);
    const enrollments = await base
      .select(['e.id', 'e.course_id', 'c.title', 'cv.module_type', 'e.status', 'e.started_at', 'e.completion_source'])
      .orderBy('c.title')
      .execute();
    const attempts =
      enrollments.length === 0
        ? []
        : await this.db
            .selectFrom('attempts')
            .select(['enrollment_id', 'attempt_number', 'status', 'score'])
            .where('enrollment_id', 'in', base.select('e.id'))
            .where('status', 'in', [...LEARNER_ATTEMPT_STATUSES])
            .where('attempt_given_back', '=', 0)
            .execute();
    // Time spent and integrity flags (ADR-028): every attempt, whatever its status or whether it counts.
    const timed =
      enrollments.length === 0
        ? []
        : await this.db
            .selectFrom('attempts as t')
            .innerJoin('course_versions as v', 'v.id', 't.course_version_id')
            .leftJoin('scorm_runtime_state as s', 's.attempt_id', 't.id')
            .select(['t.enrollment_id', 't.started_at', 't.submitted_at', 't.integrity_verdict', 'v.module_type', 's.total_seconds'])
            .where('t.enrollment_id', 'in', base.select('e.id'))
            .execute();
    const courseOf = new Map(enrollments.map((e) => [e.id, e.course_id]));
    const timedByCourse = new Map<string, { enrollmentId: string; seconds: number | null; verdict: string | null }[]>();
    for (const t of timed) {
      const courseId = courseOf.get(t.enrollment_id);
      if (!courseId) continue;
      const list = timedByCourse.get(courseId) ?? [];
      list.push({
        enrollmentId: t.enrollment_id,
        seconds: measuredSeconds({ moduleType: t.module_type, startedAt: t.started_at, submittedAt: t.submitted_at, scormSeconds: t.total_seconds == null ? null : Number(t.total_seconds) }),
        verdict: t.integrity_verdict,
      });
      timedByCourse.set(courseId, list);
    }
    const byEnrollment = new Map<string, { number: number; status: string; score: number | null }[]>();
    for (const a of attempts) {
      const list = byEnrollment.get(a.enrollment_id) ?? [];
      list.push({ number: a.attempt_number, status: a.status, score: a.score == null ? null : Number(a.score) });
      byEnrollment.set(a.enrollment_id, list);
    }
    const byCourse = new Map<string, { id: string; title: string; moduleType: string; byHand: number; rows: Parameters<typeof courseStats>[0][number][] }>();
    for (const e of enrollments) {
      const entry = byCourse.get(e.course_id) ?? { id: e.course_id, title: e.title, moduleType: e.module_type, byHand: 0, rows: [] };
      if (e.status === 'PASSED' && e.completion_source === 'MANUAL') entry.byHand += 1;
      entry.rows.push({ status: e.status, started: !!e.started_at, attempts: byEnrollment.get(e.id) ?? [] });
      byCourse.set(e.course_id, entry);
    }
    const rows: ReportRow[] = [...byCourse.values()].map((c) => {
      const s = courseStats(c.rows);
      const ti = courseTimeAndIntegrity(timedByCourse.get(c.id) ?? []);
      return {
        course: c.title,
        courseType: MODULE_TYPE_LABELS[c.moduleType as ModuleTypeCode] ?? c.moduleType,
        enrollments: s.enrollments,
        started: s.started,
        completed: s.completed,
        completedByHand: c.byHand,
        completionRatePct: s.completionRatePct,
        averageAttempts: s.averageAttempts,
        firstAttemptPassRatePct: s.firstAttemptPassRatePct,
        averageBestScore: s.averageBestScore,
        averageTimeSpentHours: ti.averageTimeSpentHours,
        integrityFlagRatePct: ti.integrityFlagRatePct,
      };
    });

    const labels = [...people.labels];
    if (q.from || q.to) labels.unshift({ label: 'Assignment start', value: `${q.from ?? 'any'} to ${q.to ?? 'any'}` });
    if (q.courseId) labels.push({ label: 'Course', value: courses.find((c) => c.id === q.courseId)?.title ?? q.courseId });
    return {
      key: 'course-effectiveness',
      title: REPORT_TITLES['course-effectiveness'],
      columns: [
        pdf(col('course', 'Course')),
        col('courseType', 'Course type'),
        pdf(col('enrollments', 'Enrollments', 'number')),
        col('started', 'Started', 'number'),
        pdf(col('completed', 'Completed', 'number')),
        pdf(col('completedByHand', 'Of which by hand', 'number')),
        pdf(col('completionRatePct', 'Completion rate %', 'percent')),
        pdf(col('averageAttempts', 'Average attempts', 'number')),
        pdf(col('firstAttemptPassRatePct', 'First-attempt pass rate %', 'percent')),
        pdf(col('averageBestScore', 'Average best score %', 'percent')),
        pdf(col('averageTimeSpentHours', 'Average time spent (hours)', 'hours')),
        pdf(col('integrityFlagRatePct', 'Integrity flag rate %', 'percent')),
      ],
      total: rows.length,
      rows: (limit) => fromArray(limit === undefined ? rows : rows.slice(0, limit)),
      help: [
        'One row for each course, counting enrollments of assignments that start in the range. Cancelled assignments are left out.',
        'Started = opened or attempted at least once. Completed = passed. Completion rate = completed ÷ enrollments.',
        'Of which by hand = completed courses that an L&D Admin marked complete on the Assignments page, rather than the employee passing them. They count as completed.',
        'Average attempts counts only enrollments with at least one attempt. Voided attempts are not counted.',
        'First-attempt pass rate = first attempts passed ÷ first attempts finished. Average best score = the average of each person’s best score.',
        'A dash on screen, or an empty cell in a download, means there is no data yet (for example, a course without a test).',
        'Average time spent = the average, over people with measured time, of the time each spent on the course: from the start to the hand-in of each test attempt, and the time SCORM courses report. Homework is not measured.',
        'Integrity flag rate = proctored attempts with the verdict Review or Invalid ÷ all proctored attempts with a verdict, including voided and given-back ones.',
      ],
      filterLabels: labels,
      filters: q,
      range: { from: q.from, to: q.to },
      options: { ...people.options, courses },
    };
  }

  // ---------- Certificate register ----------

  private async certificateRegister(actor: Actor, q: CertificateRegisterQuery): Promise<ReportRun> {
    if (!actor.permissions.includes('certificate:register')) throw AppError.notFound('Report');
    const head = await this.certificates.registerReport(actor, q, 0);
    const dateOnly = dateIn(await companyTimeZone(this.db, actor.tenantId));
    const toRow = (c: Awaited<ReturnType<CertificateService['registerReport']>>['items'][number]): ReportRow => ({
      employee: c.recipient.fullName,
      employeeCode: c.employeeCode,
      course: c.course.title,
      version: c.versionNumber,
      issued: dateOnly(c.issuedAt),
      expires: dateOnly(c.expiresAt),
      status: CERTIFICATE_STATUS_LABELS[c.status],
      revokedOn: dateOnly(c.revokedAt),
      revokeReason: c.revokeReason,
      completedByHand: c.completedByHand ? 'Yes' : null,
      verifyUrl: c.verifyUrl,
    });
    const labels: { label: string; value: string }[] = [];
    if (q.status) labels.push({ label: 'Status', value: q.status === 'EXPIRING' ? `Expiring within ${q.expiringWithinDays} days` : REGISTER_REPORT_STATUS_LABELS[q.status] });
    if (q.courseId) labels.push({ label: 'Course', value: head.courses.find((c) => c.id === q.courseId)?.title ?? q.courseId });
    if (q.q) labels.push({ label: 'Person', value: q.q });
    return {
      key: 'certificate-register',
      title: REPORT_TITLES['certificate-register'],
      columns: [
        pdf(col('employee', 'Person')),
        pdf(col('employeeCode', 'Employee code')),
        pdf(col('course', 'Course')),
        pdf(col('version', 'Version', 'number')),
        pdf(col('issued', 'Issued', 'date')),
        pdf(col('expires', 'Expires', 'date')),
        pdf(col('status', 'Status')),
        pdf(col('revokedOn', 'Revoked on', 'date')),
        col('revokeReason', 'Revoke reason'),
        pdf(col('completedByHand', 'Completed by hand')),
        col('verifyUrl', 'Verification link'),
      ],
      total: head.total,
      rows: (limit) => {
        const certificates = this.certificates;
        return (async function* () {
          const { items } = await certificates.registerReport(actor, q, limit);
          for (const c of items) yield toRow(c);
        })();
      },
      help: [
        'The same certificates as the Certificates page, newest first. Status is worked out when the report runs.',
        'Expiring soon = valid now and expiring within the chosen number of days. A blank expiry date means the certificate never expires.',
        'The verification link opens the public check page for the certificate.',
        'Completed by hand = Yes when an L&D Admin marked the course complete on the Assignments page; the public check page says "Marked complete by L&D".',
      ],
      filterLabels: labels,
      filters: q,
      range: {},
      options: { ...EMPTY_OPTIONS, courses: head.courses },
    };
  }

  // ---------- Audit log ----------

  private async auditLog(actor: Actor, q: AuditLogReportQuery): Promise<ReportRun> {
    // Same rule as the Audit Log page: tenant-wide access with audit:read.
    if (!actor.permissions.includes('audit:read') || !this.scope.hasTenantScope(actor)) throw AppError.notFound('Report');
    const base = auditLogQuery(this.db, actor.tenantId, q);
    const count = await base.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirst();
    const select = base.select([...AUDIT_LOG_COLUMNS]).orderBy('a.id', 'desc');
    type Row = Awaited<ReturnType<typeof select.execute>>[number];
    const toRow = (r: Row): ReportRow => ({
      time: isoOrNull(r.created_at),
      person: r.full_name ?? null,
      email: r.actor_email,
      action: r.action,
      resourceType: r.resource_type,
      resourceId: r.resource_id,
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      details: r.details ? JSON.stringify(r.details) : null,
    });
    const people = q.actorId ? await this.db.selectFrom('users').select('full_name').where('id', '=', q.actorId).where('tenant_id', '=', actor.tenantId).executeTakeFirst() : null;
    const labels: { label: string; value: string }[] = [];
    if (q.from || q.to) labels.push({ label: 'Dates', value: `${q.from ?? 'any'} to ${q.to ?? 'any'}` });
    if (q.actorId) labels.push({ label: 'Person', value: people?.full_name ?? q.actorId });
    if (q.action) labels.push({ label: 'Action starts with', value: q.action });
    if (q.resourceType) labels.push({ label: 'Record type', value: q.resourceType });
    if (q.resourceId) labels.push({ label: 'Record ID', value: q.resourceId });
    return {
      key: 'audit-log',
      title: REPORT_TITLES['audit-log'],
      columns: [
        pdf(col('time', 'Time (UTC)', 'datetime')),
        pdf(col('person', 'Person')),
        col('email', 'Email'),
        pdf(col('action', 'Action')),
        pdf(col('resourceType', 'Record type')),
        pdf(col('resourceId', 'Record ID')),
        col('ipAddress', 'IP address'),
        col('userAgent', 'Browser'),
        pdf(col('details', 'Details')),
      ],
      total: Number(count?.n ?? 0),
      rows: (limit) =>
        limit !== undefined
          ? (async function* () {
              for (const r of await select.limit(limit).execute()) yield toRow(r);
            })()
          : (async function* () {
              for await (const r of select.stream(500)) yield toRow(r);
            })(),
      help: ['The same entries as the Audit Log page, newest first. Details are shown as recorded.'],
      filterLabels: labels,
      filters: q,
      range: { from: q.from, to: q.to },
      options: EMPTY_OPTIONS,
    };
  }

  // ---------- Integrity review (ADR-028) ----------

  private async integrityReview(actor: Actor, q: IntegrityReviewQuery): Promise<ReportRun> {
    const zone = await companyTimeZone(this.db, actor.tenantId);
    const dateOnly = dateIn(zone);
    const [people, courses] = await Promise.all([this.people(actor, q), this.courseOptions(actor.tenantId)]);
    let base = this.db
      .selectFrom('attempts as t')
      .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('a.assignee_id', 'in', people.filtered.select('u.id'))
      .where('t.integrity_verdict', 'in', q.verdict ? [q.verdict] : [...INTEGRITY_REPORT_VERDICTS])
      .where('t.status', '<>', 'IN_PROGRESS')
      .where('t.submitted_at', '>=', companyDayStart(q.from, zone))
      .where('t.submitted_at', '<', companyDayStart(addDays(q.to, 1), zone));
    if (q.courseId) base = base.where('e.course_id', '=', q.courseId);
    const attempts = await base
      .select((eb) => [
        't.id',
        'u.full_name',
        'c.title',
        't.attempt_number',
        't.submitted_at',
        't.integrity_verdict',
        't.integrity_score',
        't.integrity_policy_id',
        't.attempt_given_back',
        eb.fn.coalesce(sql<number | null>`JSON_LENGTH(t.draw, '$.questionKeys')`, sql<number>`0`).as('question_count'),
      ])
      .orderBy('t.submitted_at')
      .orderBy('u.full_name')
      .orderBy('t.id')
      .execute();

    const policyIds = [...new Set(attempts.flatMap((a) => (a.integrity_policy_id ? [a.integrity_policy_id] : [])))];
    const [decisions, events, policies] =
      attempts.length === 0
        ? [[], [], []]
        : await Promise.all([
            this.db
              .selectFrom('review_decisions as d')
              .innerJoin('users as r', 'r.id', 'd.decided_by')
              .select(['d.attempt_id', 'd.action', 'd.decided_as', 'd.created_at', 'r.full_name'])
              .where('d.attempt_id', 'in', base.select('t.id'))
              .orderBy('d.created_at')
              .orderBy('d.id')
              .execute(),
            this.db
              .selectFrom('attempt_events')
              .select(['attempt_id', 'event_type', 'occurred_at', 'payload'])
              .where('attempt_id', 'in', base.select('t.id'))
              .where('event_type', 'in', [...INTEGRITY_EVENTS])
              .orderBy('attempt_id')
              .orderBy('sequence_no')
              .execute(),
            policyIds.length === 0
              ? Promise.resolve([])
              : this.db.selectFrom('integrity_policies').select(['id', 'rules']).where('tenant_id', '=', actor.tenantId).where('id', 'in', policyIds).execute(),
          ]);
    const rulesById = new Map(policies.map((p) => [p.id, parseIntegrityRules(p.rules)]));
    const eventsOf = new Map<string, { type: string; at: Date; payload: Record<string, unknown> }[]>();
    for (const e of events) {
      const list = eventsOf.get(e.attempt_id) ?? [];
      list.push({ type: e.event_type, at: new Date(e.occurred_at), payload: (e.payload ?? {}) as Record<string, unknown> });
      eventsOf.set(e.attempt_id, list);
    }
    const decisionsOf = new Map<string, typeof decisions>();
    for (const d of decisions) decisionsOf.set(d.attempt_id, [...(decisionsOf.get(d.attempt_id) ?? []), d]);
    const holidays = new Set(
      (await this.db.selectFrom('public_holidays').select('holiday_date').where('tenant_id', '=', actor.tenantId).where('holiday_date', '>=', q.from).execute()).map((h) =>
        typeof h.holiday_date === 'string' ? h.holiday_date : new Date(h.holiday_date).toISOString().slice(0, 10),
      ),
    );

    const all = attempts.map((t) => {
      const history = decisionsOf.get(t.id) ?? [];
      const current = currentDecision(history);
      const first = history.find((d) => d.action !== 'NOTE') ?? null;
      const outcome = reviewOutcome(current);
      const rules = (t.integrity_policy_id && rulesById.get(t.integrity_policy_id)) || DEFAULT_INTEGRITY_RULES;
      const integrity = scoreIntegrity(eventsOf.get(t.id) ?? [], rules, { questionCount: Number(t.question_count ?? 0) });
      const row: ReportRow = {
        person: t.full_name,
        course: t.title,
        attemptNumber: t.attempt_number,
        submitted: isoOrNull(t.submitted_at),
        verdict: INTEGRITY_VERDICT_LABELS[t.integrity_verdict ?? ''] ?? t.integrity_verdict,
        integrityScore: t.integrity_score == null ? null : Number(t.integrity_score),
        reasons: mainIntegrityReasons(integrity.breakdown).join('; ') || null,
        outcome: REVIEW_OUTCOME_LABELS[outcome],
        decidedBy: current?.full_name ?? null,
        decidedAs: current ? (REVIEWER_ROLE_LABELS[current.decided_as] ?? current.decided_as) : null,
        decided: current ? isoOrNull(current.created_at) : null,
        workingDaysToDecision: first ? workingDaysWaited(dateOnly(t.submitted_at)!, dateOnly(first.created_at)!, holidays) : null,
        givenBack: t.attempt_given_back ? 'Yes' : 'No',
      };
      return { row, verdict: t.integrity_verdict ?? '', outcome };
    });
    // Read-only viewers (Auditors) see decided items only, as in the review queue (ADR-024).
    const readOnly = !actor.permissions.includes('review:decide');
    const shown = all.filter((x) => (!readOnly || x.outcome !== 'WAITING') && (!q.outcome || x.outcome === q.outcome));
    const rows = shown.map((x) => x.row);

    const labels = [{ label: 'Handed in', value: `${q.from} to ${q.to}` }, ...people.labels];
    if (q.courseId) labels.push({ label: 'Course', value: courses.find((c) => c.id === q.courseId)?.title ?? q.courseId });
    if (q.verdict) labels.push({ label: 'Verdict', value: INTEGRITY_VERDICT_LABELS[q.verdict]! });
    if (q.outcome) labels.push({ label: 'Outcome', value: REVIEW_OUTCOME_LABELS[q.outcome] });
    return {
      key: 'integrity-review',
      title: REPORT_TITLES['integrity-review'],
      columns: [
        pdf(col('person', 'Person')),
        pdf(col('course', 'Course')),
        pdf(col('attemptNumber', 'Attempt', 'number')),
        pdf(col('submitted', 'Handed in (UTC)', 'datetime')),
        pdf(col('verdict', 'Verdict')),
        pdf(col('integrityScore', 'Integrity score', 'number')),
        pdf(col('reasons', 'Main reasons')),
        pdf(col('outcome', 'Outcome')),
        pdf(col('decidedBy', 'Decided by')),
        col('decidedAs', 'Decided as'),
        col('decided', 'Decided (UTC)', 'datetime'),
        pdf(col('workingDaysToDecision', 'Working days to decision', 'number')),
        col('givenBack', 'Given back'),
      ],
      total: rows.length,
      rows: (limit) => fromArray(limit === undefined ? rows : rows.slice(0, limit)),
      help: [
        `By verdict: ${countSummary(
          shown.map((x) => x.verdict),
          INTEGRITY_REPORT_VERDICTS,
          INTEGRITY_VERDICT_LABELS,
        )}. By outcome: ${countSummary(
          shown.map((x) => x.outcome),
          REVIEW_OUTCOMES,
          REVIEW_OUTCOME_LABELS,
        )}.`,
        'Proctored attempts handed in during the range that the integrity check flagged for review (verdict Review) or voided (verdict Invalid).',
        ...(readOnly ? ['Attempts still waiting for a decision are not shown to read-only viewers.'] : []),
        'Main reasons = the rules that took the most points from the integrity score, worked out from the attempt’s recorded events with the policy version it started with.',
        'Outcome = the review decision in force: the latest one, as an L&D Admin may have changed the first. Notes are not decisions.',
        'Working days to decision = weekdays that are not company holidays, from the day after the hand-in to the first decision. Blank while waiting.',
        'Given back = a voided attempt a reviewer gave back, so it does not count against the attempt limit.',
      ],
      filterLabels: labels,
      filters: q,
      range: { from: q.from, to: q.to },
      options: { ...people.options, courses },
    };
  }

  // ---------- Activity over time (ADR-028) ----------

  private async activity(actor: Actor, q: ActivityQuery): Promise<ReportRun> {
    const [people, courses] = await Promise.all([this.people(actor, q), this.courseOptions(actor.tenantId)]);
    const zone = await companyTimeZone(this.db, actor.tenantId);
    const fromAt = companyDayStart(q.from, zone);
    const toAt = companyDayStart(addDays(q.to, 1), zone);
    const enrolled = () => {
      let qb = this.db
        .selectFrom('enrollments as e')
        .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
        .where('a.tenant_id', '=', actor.tenantId)
        .where('a.deleted_at', 'is', null)
        .where('a.assignee_id', 'in', people.filtered.select('u.id'));
      if (q.courseId) qb = qb.where('e.course_id', '=', q.courseId);
      return qb;
    };
    const day = (d: Date | string) => companyDateOf(d, zone);

    const [started, eventDays, completions, passes, certificates] = await Promise.all([
      enrolled()
        .innerJoin('attempts as t', 't.enrollment_id', 'e.id')
        .innerJoin('course_versions as v', 'v.id', 't.course_version_id')
        .leftJoin('scorm_runtime_state as s', 's.attempt_id', 't.id')
        .select(['a.assignee_id', 't.started_at', 't.submitted_at', 'v.module_type', 's.total_seconds'])
        .where('t.started_at', '>=', fromAt)
        .where('t.started_at', '<', toAt)
        .execute(),
      enrolled()
        .innerJoin('attempts as t', 't.enrollment_id', 'e.id')
        .innerJoin('attempt_events as ev', 'ev.attempt_id', 't.id')
        .select(['a.assignee_id', sql<string>`DATE_FORMAT(ev.occurred_at, '%Y-%m-%d')`.as('day')])
        .distinct()
        .where('ev.event_type', 'in', ['answer.saved', 'scorm.commit'])
        .where('ev.occurred_at', '>=', fromAt)
        .where('ev.occurred_at', '<', toAt)
        .execute(),
      enrolled().select('e.completed_at').where('e.completed_at', '>=', fromAt).where('e.completed_at', '<', toAt).execute(),
      enrolled()
        .innerJoin('attempts as t', 't.enrollment_id', 'e.id')
        .select('t.submitted_at')
        .where('t.status', '=', 'PASSED')
        .where('t.submitted_at', '>=', fromAt)
        .where('t.submitted_at', '<', toAt)
        .execute(),
      (() => {
        let qb = this.db
          .selectFrom('certificates as c')
          .select('c.issued_at')
          .where('c.tenant_id', '=', actor.tenantId)
          .where('c.user_id', 'in', people.filtered.select('u.id'))
          .where('c.issued_at', '>=', fromAt)
          .where('c.issued_at', '<', toAt);
        if (q.courseId) qb = qb.where('c.course_id', '=', q.courseId);
        return qb.execute();
      })(),
    ]);

    const periods = activityPeriods(q.from, q.to, q.groupBy);
    const indexOf = new Map<string, number>();
    periods.forEach((p, i) => {
      for (let d = p.from; d <= p.to; d = addDays(d, 1)) indexOf.set(d, i);
    });
    const figures = periods.map(() => ({ active: new Set<string>(), started: 0, completions: 0, passes: 0, certificates: 0, seconds: 0, measured: 0 }));
    const at = (d: Date | string | null) => (d == null ? undefined : figures[indexOf.get(day(d)) ?? -1]);
    const everyone = new Set<string>();
    for (const t of started) {
      const f = at(t.started_at);
      if (!f) continue;
      f.started++;
      f.active.add(t.assignee_id);
      everyone.add(t.assignee_id);
      const seconds = measuredSeconds({ moduleType: t.module_type, startedAt: t.started_at, submittedAt: t.submitted_at, scormSeconds: t.total_seconds == null ? null : Number(t.total_seconds) });
      if (seconds != null) {
        f.seconds += seconds;
        f.measured++;
      }
    }
    for (const e of eventDays) {
      const i = indexOf.get(e.day);
      if (i === undefined) continue;
      figures[i]!.active.add(e.assignee_id);
      everyone.add(e.assignee_id);
    }
    for (const c of completions) {
      const f = at(c.completed_at);
      if (f) f.completions++;
    }
    for (const p of passes) {
      const f = at(p.submitted_at);
      if (f) f.passes++;
    }
    for (const c of certificates) {
      const f = at(c.issued_at);
      if (f) f.certificates++;
    }
    const rows: ReportRow[] = periods.map((p, i) => {
      const f = figures[i]!;
      return {
        period: p.label,
        from: p.from,
        to: p.to,
        activeLearners: f.active.size,
        attemptsStarted: f.started,
        completions: f.completions,
        passes: f.passes,
        certificates: f.certificates,
        timeSpentHours: f.measured ? secondsToHours(f.seconds) : null,
      };
    });
    const sum = (k: 'started' | 'completions' | 'passes' | 'certificates') => figures.reduce((s, f) => s + f[k], 0);
    const totalSeconds = figures.reduce((s, f) => s + f.seconds, 0);

    const labels = [
      { label: 'Dates', value: `${q.from} to ${q.to}` },
      { label: 'Grouped by', value: ACTIVITY_GROUPING_LABELS[q.groupBy] },
      ...people.labels,
    ];
    if (q.courseId) labels.push({ label: 'Course', value: courses.find((c) => c.id === q.courseId)?.title ?? q.courseId });
    return {
      key: 'activity',
      title: REPORT_TITLES.activity,
      columns: [
        pdf(col('period', ACTIVITY_GROUPING_LABELS[q.groupBy])),
        col('from', 'From', 'date'),
        col('to', 'To', 'date'),
        pdf(col('activeLearners', 'Active learners', 'number')),
        pdf(col('attemptsStarted', 'Attempts started', 'number')),
        pdf(col('completions', 'Completions', 'number')),
        pdf(col('passes', 'Passes', 'number')),
        pdf(col('certificates', 'Certificates issued', 'number')),
        pdf(col('timeSpentHours', 'Time spent (hours)', 'hours')),
      ],
      total: rows.length,
      rows: (limit) => fromArray(limit === undefined ? rows : rows.slice(0, limit)),
      help: [
        `Whole range: ${everyone.size} active learner${everyone.size === 1 ? '' : 's'}, ${sum('started')} attempts started, ${sum('completions')} completions, ${sum('passes')} passes, ${sum('certificates')} certificates, ${secondsToHours(totalSeconds)} hours measured.`,
        'Active learners = different people who started an attempt, saved an answer or whose SCORM course saved progress in the period. One person counts once per period.',
        'Completions = courses completed (passed, or a SCORM course finished) in the period. Passes = attempts passed, by the day they were handed in. Certificates = certificates issued, including ones revoked later.',
        'Time spent counts attempts started in the period: from the start to the hand-in for tests, and the time SCORM courses report. Homework is not measured. Blank = nothing measured.',
        'Days are UTC. Weeks start on Monday; the first and last period may be cut short by the dates chosen.',
      ],
      filterLabels: labels,
      filters: q,
      range: { from: q.from, to: q.to },
      options: { ...people.options, courses },
    };
  }

  // ---------- Weekly Matrix (current view) ----------

  private async weeklyMatrix(actor: Actor, q: MatrixQuery, today: string): Promise<ReportRun> {
    if (!actor.permissions.includes('matrix:read')) throw AppError.notFound('Report');
    const view = await this.matrix.weekly(actor, q, today);
    const dayCol = (date: string) => `day_${date}`;
    const dayLabel = (date: string) => new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
    const rows: ReportRow[] = view.rows.map((r) => {
      const row: ReportRow = {
        employee: r.user.fullName,
        email: r.user.email,
        stack: r.user.techStack,
        manager: r.manager?.fullName ?? null,
        resourceModel: RESOURCE_MODEL_LABELS[r.user.resourceModel] ?? r.user.resourceModel,
      };
      for (const d of r.days) {
        const parts: string[] = [];
        if (d.holiday) parts.push(`Public holiday: ${d.holiday}`);
        for (const b of d.blocks) {
          const kind = b.kind === 'PROJECT' ? 'Project' : 'Training';
          const progress = b.kind === 'LEARNING' && b.progressPct !== undefined ? `, ${b.progressPct}%` : '';
          parts.push(`${b.title} (${kind}${progress}) ${formatHours(b.hours)}`);
        }
        if (d.freeHours > 0) parts.push(`Bench ${formatHours(d.freeHours)}`);
        if (d.overbookedHours > 0) parts.push(`Over by ${formatHours(d.overbookedHours)}`);
        row[dayCol(d.date)] = parts.join('; ') || null;
      }
      row.capacityHours = r.summary.capacityHours;
      row.deployedHours = r.summary.deployedHours;
      row.trainingHours = r.summary.trainingHours;
      row.benchHours = r.summary.benchHours;
      row.overbookedHours = r.summary.overbookedHours;
      row.summary = r.summary.label;
      row.overdue = r.hasOverdue ? 'Yes' : 'No';
      return row;
    });
    const labels: { label: string; value: string }[] = [{ label: 'Week', value: `${view.days[0]} to ${view.days[view.days.length - 1]}` }];
    if (q.stack) labels.push({ label: 'Tech stack', value: q.stack });
    if (q.managerId) labels.push({ label: 'Manager', value: view.filters.managers.find((m) => m.id === q.managerId)?.fullName ?? q.managerId });
    if (q.status && q.status !== 'ALL') labels.push({ label: 'Status', value: { BENCH_ONLY: 'Bench only', IN_PROGRESS: 'In progress', OVERDUE: 'Overdue', FLAGGED: 'Flagged' }[q.status] });
    if (q.courseId || q.bundleId) {
      const options = await this.matrixPeople.options(actor);
      if (q.bundleId) labels.push({ label: 'Bundle', value: options.bundles.find((b) => b.id === q.bundleId)?.title ?? q.bundleId });
      if (q.courseId) labels.push({ label: 'Course', value: options.courses.find((c) => c.id === q.courseId)?.title ?? q.courseId });
    }
    if (q.q) labels.push({ label: 'Search', value: q.q });
    return {
      key: 'weekly-matrix',
      title: REPORT_TITLES['weekly-matrix'],
      columns: [
        pdf(col('employee', 'Employee')),
        col('email', 'Email'),
        col('stack', 'Tech stack'),
        col('manager', 'Manager'),
        col('resourceModel', 'Resource model'),
        ...view.days.map((d) => pdf(col(dayCol(d), dayLabel(d)))),
        col('capacityHours', 'Working hours', 'hours'),
        col('deployedHours', 'Deployed hours', 'hours'),
        col('trainingHours', 'Training hours', 'hours'),
        col('benchHours', 'Bench hours', 'hours'),
        col('overbookedHours', 'Over by (hours)', 'hours'),
        pdf(col('summary', 'Summary')),
        col('overdue', 'Has overdue training'),
      ],
      total: rows.length,
      rows: (limit) => fromArray(limit === undefined ? rows : rows.slice(0, limit)),
      help: [
        'The Weekly Matrix as shown on screen for this week and these filters.',
        'Each day lists project and training blocks with their hours, and the bench time left. Bench = working hours minus project and training hours, never below 0.',
      ],
      filterLabels: labels,
      filters: q,
      range: weekRange(view.weekStart),
      options: EMPTY_OPTIONS,
    };
  }
}
