import { Inject, Injectable } from '@nestjs/common';
import {
  benchFigures,
  CERTIFICATE_STATUS_LABELS,
  courseStats,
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
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { parse } from '../../common/zod';
import { DB } from '../../db/database';
import { AUDIT_LOG_COLUMNS, auditLogQuery } from '../audit/audit-log.service';
import { WorkPatternService } from '../calendar/work-pattern.service';
import { CertificateService } from '../certificates/certificate.service';
import { ScopeService } from '../iam/scope.service';
import { LEARNER_ATTEMPT_STATUSES } from '../learning/attempt-count';
import { MatrixService, todayUtc } from '../matrix/matrix.service';

// Attempts counted below follow the one "attempts used" rule (learning/attempt-count.ts).
const NO_TEST_TYPES: readonly string[] = ['FLASHCARDS', 'GUIDED_LEARNING'];

export const REPORT_EXPORT_AUDIT_ACTION = 'report.export';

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
const isoOrNull = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const dateOnly = (d: Date | string | null) => (d ? new Date(d).toISOString().slice(0, 10) : null);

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
  async startExport(actor: Actor, meta: RequestMeta, key: ExportKey, raw: unknown, format: ExportFormat, today = todayUtc()) {
    const run = await this.run(actor, key, raw, today);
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
    return { run, filename: exportFileName(key, format, run.range, today) };
  }

  async run(actor: Actor, key: ExportKey, raw: unknown, today = todayUtc()): Promise<ReportRun> {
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
      case 'weekly-matrix':
        return this.weeklyMatrix(actor, parse(REPORT_QUERY_SCHEMAS[key], raw), today);
    }
  }

  // ---------- People in scope ----------

  /**
   * The people a report covers: everyone for tenant-wide roles; for anyone else the people in their scope
   * except themselves, as on the Weekly Matrix. Filter options come from everyone in scope.
   */
  private async people(actor: Actor, f: { stack?: string; departmentId?: string; managerId?: string }, resourcesOnly = false) {
    const visibility = await this.scope.visibility(actor);
    let base = this.db
      .selectFrom('users as u')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .leftJoin('departments as d', 'd.id', 'u.department_id')
      .where('u.tenant_id', '=', actor.tenantId)
      .where('u.deleted_at', 'is', null);
    if (resourcesOnly) base = base.where('u.status', '=', 'ACTIVE').where('u.resource_model', '<>', 'UNASSIGNED');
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
      };
    };

    const labels = [...people.labels];
    if (q.dueFrom || q.dueTo) labels.unshift({ label: 'Due date', value: `${q.dueFrom ?? 'any'} to ${q.dueTo ?? 'any'}` });
    if (q.status) labels.push({ label: 'Status', value: PROGRESS_STATUS_LABELS[q.status] ?? q.status });
    return {
      key: 'employee-progress',
      title: REPORT_TITLES['employee-progress'],
      columns: [
        col('employee', 'Employee'),
        col('employeeCode', 'Employee code'),
        col('department', 'Department'),
        col('stack', 'Tech stack'),
        col('manager', 'Manager'),
        col('bundle', 'Bundle'),
        col('course', 'Course'),
        col('courseType', 'Course type'),
        col('status', 'Status'),
        col('progressPct', 'Progress %', 'percent'),
        col('bestScore', 'Best score %', 'percent'),
        col('attemptsUsed', 'Attempts used', 'number'),
        col('attemptsAllowed', 'Attempts allowed'),
        col('dueDate', 'Due date', 'date'),
        col('daysOverdue', 'Days overdue', 'number'),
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
      ],
      filterLabels: labels,
      filters: q,
      range: { from: q.dueFrom, to: q.dueTo },
      options: people.options,
    };
  }

  // ---------- Bench utilization ----------

  private async benchUtilization(actor: Actor, q: BenchUtilizationQuery): Promise<ReportRun> {
    const people = await this.people(actor, q, true);
    const users = await people.filtered
      .select(['u.id', 'u.full_name', 'u.tech_stack', 'u.resource_model', 'm.full_name as manager'])
      .orderBy('u.full_name')
      .execute();
    const ids = users.map((u) => u.id);
    const days = workingDaysBetween(q.from, q.to);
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
        col('employee', 'Employee'),
        col('stack', 'Tech stack'),
        col('manager', 'Manager'),
        col('resourceModel', 'Resource model'),
        col('capacityHours', 'Working hours', 'hours'),
        col('projectHours', 'Project hours', 'hours'),
        col('benchAvailableHours', 'Bench hours available', 'hours'),
        col('trainingScheduledHours', 'Training hours scheduled', 'hours'),
        col('trainingCompletedHours', 'Training hours completed', 'hours'),
        col('benchUnusedHours', 'Bench hours unused', 'hours'),
        col('utilizationPct', 'Utilization %', 'percent'),
        col('nothingAssigned', 'Nothing assigned'),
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
        `Covers people on the Weekly Matrix (active, with a resource model). ${days.length} working day${days.length === 1 ? '' : 's'} in the range.`,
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
    const enrollments = await base.select(['e.id', 'e.course_id', 'c.title', 'cv.module_type', 'e.status', 'e.started_at']).orderBy('c.title').execute();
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
    const byEnrollment = new Map<string, { number: number; status: string; score: number | null }[]>();
    for (const a of attempts) {
      const list = byEnrollment.get(a.enrollment_id) ?? [];
      list.push({ number: a.attempt_number, status: a.status, score: a.score == null ? null : Number(a.score) });
      byEnrollment.set(a.enrollment_id, list);
    }
    const byCourse = new Map<string, { title: string; moduleType: string; rows: Parameters<typeof courseStats>[0][number][] }>();
    for (const e of enrollments) {
      const entry = byCourse.get(e.course_id) ?? { title: e.title, moduleType: e.module_type, rows: [] };
      entry.rows.push({ status: e.status, started: !!e.started_at, attempts: byEnrollment.get(e.id) ?? [] });
      byCourse.set(e.course_id, entry);
    }
    const rows: ReportRow[] = [...byCourse.values()].map((c) => {
      const s = courseStats(c.rows);
      return {
        course: c.title,
        courseType: MODULE_TYPE_LABELS[c.moduleType as ModuleTypeCode] ?? c.moduleType,
        enrollments: s.enrollments,
        started: s.started,
        completed: s.completed,
        completionRatePct: s.completionRatePct,
        averageAttempts: s.averageAttempts,
        firstAttemptPassRatePct: s.firstAttemptPassRatePct,
        averageBestScore: s.averageBestScore,
      };
    });

    const labels = [...people.labels];
    if (q.from || q.to) labels.unshift({ label: 'Assignment start', value: `${q.from ?? 'any'} to ${q.to ?? 'any'}` });
    if (q.courseId) labels.push({ label: 'Course', value: courses.find((c) => c.id === q.courseId)?.title ?? q.courseId });
    return {
      key: 'course-effectiveness',
      title: REPORT_TITLES['course-effectiveness'],
      columns: [
        col('course', 'Course'),
        col('courseType', 'Course type'),
        col('enrollments', 'Enrollments', 'number'),
        col('started', 'Started', 'number'),
        col('completed', 'Completed', 'number'),
        col('completionRatePct', 'Completion rate %', 'percent'),
        col('averageAttempts', 'Average attempts', 'number'),
        col('firstAttemptPassRatePct', 'First-attempt pass rate %', 'percent'),
        col('averageBestScore', 'Average best score %', 'percent'),
      ],
      total: rows.length,
      rows: (limit) => fromArray(limit === undefined ? rows : rows.slice(0, limit)),
      help: [
        'One row for each course, counting enrollments of assignments that start in the range. Cancelled assignments are left out.',
        'Started = opened or attempted at least once. Completed = passed. Completion rate = completed ÷ enrollments.',
        'Average attempts counts only enrollments with at least one attempt. Voided attempts are not counted.',
        'First-attempt pass rate = first attempts passed ÷ first attempts finished. Average best score = the average of each person’s best score.',
        'A dash on screen, or an empty cell in a download, means there is no data yet (for example, a course without a test).',
        'Average time spent and integrity flag rate are not shown yet: they need the exam integrity engine and activity data.',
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
        col('employee', 'Person'),
        col('employeeCode', 'Employee code'),
        col('course', 'Course'),
        col('version', 'Version', 'number'),
        col('issued', 'Issued', 'date'),
        col('expires', 'Expires', 'date'),
        col('status', 'Status'),
        col('revokedOn', 'Revoked on', 'date'),
        col('revokeReason', 'Revoke reason'),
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
        col('time', 'Time (UTC)', 'datetime'),
        col('person', 'Person'),
        col('email', 'Email'),
        col('action', 'Action'),
        col('resourceType', 'Record type'),
        col('resourceId', 'Record ID'),
        col('ipAddress', 'IP address'),
        col('userAgent', 'Browser'),
        col('details', 'Details'),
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
    if (q.status && q.status !== 'ALL') labels.push({ label: 'Status', value: { BENCH_ONLY: 'Bench only', IN_PROGRESS: 'In progress', OVERDUE: 'Overdue' }[q.status] });
    if (q.q) labels.push({ label: 'Search', value: q.q });
    return {
      key: 'weekly-matrix',
      title: REPORT_TITLES['weekly-matrix'],
      columns: [
        col('employee', 'Employee'),
        col('email', 'Email'),
        col('stack', 'Tech stack'),
        col('manager', 'Manager'),
        col('resourceModel', 'Resource model'),
        ...view.days.map((d) => col(dayCol(d), dayLabel(d))),
        col('capacityHours', 'Working hours', 'hours'),
        col('deployedHours', 'Deployed hours', 'hours'),
        col('trainingHours', 'Training hours', 'hours'),
        col('benchHours', 'Bench hours', 'hours'),
        col('overbookedHours', 'Over by (hours)', 'hours'),
        col('summary', 'Summary'),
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
