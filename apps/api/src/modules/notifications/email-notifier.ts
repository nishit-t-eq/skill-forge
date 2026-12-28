import { addDays, ALWAYS_SENT_EMAILS, emailRetryDelayMinutes, RETENTION_DATA_CLASS_LABELS, REVIEW_ACTION_LABELS, type RetentionDataClass, type EmailSkipReason, type EmailTemplate } from '@skillforge/shared';
import { sql } from 'kysely';
import type { AppConfig } from '../../config/config';
import type { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { DomainEvent } from '../../worker/outbox-relay';
import { planChanges, renderEmail, type AssignmentPlan, type TemplateData } from './email-templates';
import { shortMailError, smtpTransport, type MailTransport } from './mail-transport';
import { clock } from '../../common/clock';
import { companyDateOf, companyTimeZone, todayInZone } from '../../common/company-time';

/** How long a claimed email is held by one worker before another may try it (crash safety). */
const CLAIM_LEASE_MINUTES = 10;
/** Overdue emails are caught up for this many days after the due date (worker was down on the day). */
const OVERDUE_CATCH_UP_DAYS = 7;
/** "Due soon" goes when the due date is this many days away or fewer. */
export const DUE_SOON_DAYS = 3;
/** Changes to one assignment within this time go in one email. */
export const CHANGE_WAIT_MINUTES = 10;

export interface EmailNotifierOptions {
  enabled: boolean;
  appBaseUrl: string;
  maxPerMinute: number;
  /** Removed from any error text before it is stored. */
  secrets: (string | undefined)[];
}

export type QueueResult = 'queued' | 'skipped' | 'duplicate' | 'no-user';

interface Recipient {
  status: string;
  email: string;
  email_notifications: number;
  deleted_at: Date | null;
}

const minutesFrom = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);
const isDuplicate = (err: unknown) => (err as { code?: string } | null)?.code === 'ER_DUP_ENTRY';
const dateOnly = (d: Date | string) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

/**
 * Email notifications (ADR-021). Domain events and the daily due-date check become rows in
 * email_notifications (one per dedupe key); `sendDue` sends them with retries and a per-minute limit.
 * Used by the worker, and by the API for the admin test email.
 */
export class EmailNotifier {
  constructor(
    private readonly db: DB,
    private readonly opts: EmailNotifierOptions,
    /** The mail server connection; null when email is off. Replaced by a fake in tests. */
    public transport: MailTransport | null,
    private readonly now: () => Date = () => clock.now(),
  ) {}

  static fromConfig(db: DB, config: AppConfig, transport: MailTransport | null = smtpTransport(config)): EmailNotifier {
    return new EmailNotifier(
      db,
      { enabled: config.emailEnabled, appBaseUrl: config.APP_BASE_URL, maxPerMinute: config.MAIL_MAX_PER_MINUTE, secrets: [config.SMTP_PASSWORD, config.SMTP_USER] },
      transport,
    );
  }

  get enabled(): boolean {
    return this.opts.enabled && this.transport !== null;
  }

  private skipReason(user: Recipient | undefined, template: EmailTemplate): EmailSkipReason | null {
    if (!this.enabled) return 'EMAIL_OFF';
    if (!user || user.status !== 'ACTIVE' || user.deleted_at !== null) return 'INACTIVE';
    if (!user.email.trim()) return 'NO_EMAIL';
    if (!user.email_notifications && !ALWAYS_SENT_EMAILS.includes(template)) return 'OPTED_OUT';
    return null;
  }

  private recipient(tenantId: string, userId: string): Promise<Recipient | undefined> {
    return this.db
      .selectFrom('users')
      .select(['status', 'email', 'email_notifications', 'deleted_at'])
      .where('id', '=', userId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
  }

  /**
   * Records one email. Nothing happens if an email with the same dedupe key exists. When email is off,
   * or the person is not active, has no address or turned emails off, the row is SKIPPED with the reason.
   */
  async queue<T extends EmailTemplate>(input: { tenantId: string; userId: string; template: T; dedupeKey: string; data: TemplateData[T]; sendAt?: Date }): Promise<QueueResult> {
    const user = await this.recipient(input.tenantId, input.userId);
    if (!user) return 'no-user';
    const skip = this.skipReason(user, input.template);
    try {
      await this.db
        .insertInto('email_notifications')
        .values({
          id: newId(),
          tenant_id: input.tenantId,
          user_id: input.userId,
          template: input.template,
          dedupe_key: input.dedupeKey.slice(0, 150),
          data: JSON.stringify(input.data),
          status: skip ? 'SKIPPED' : 'PENDING',
          skip_reason: skip,
          next_attempt_at: input.sendAt ?? this.now(),
          created_at: this.now(),
        })
        .execute();
    } catch (err) {
      if (isDuplicate(err)) return 'duplicate';
      throw err;
    }
    return skip ? 'skipped' : 'queued';
  }

  /** Outbox handler: turns the events that mean an email into queued emails. Other events are ignored. */
  handleEvent = async (event: DomainEvent): Promise<void> => {
    if (event.event_type === 'assignment.created') await this.onAssignmentCreated(event.tenant_id, event.aggregate_id);
    else if (event.event_type === 'certificate.issued') await this.onCertificateIssued(event.tenant_id, event.aggregate_id);
    else if (event.event_type === 'attempt.flagged') await this.onAttemptFlagged(event.tenant_id, event.aggregate_id);
    else if (event.event_type === 'attempt.grading') await this.onAttemptGrading(event.tenant_id, event.aggregate_id);
    else if (event.event_type === 'review.overridden') await this.onReviewOverridden(event.tenant_id, event.payload as { decisionId?: string });
    else if (event.event_type === 'review.decided') await this.onReviewDecided(event.tenant_id, event.payload as { decisionId?: string });
    else if (event.event_type === 'assignment.updated') await this.onAssignmentUpdated(event);
    else if (event.event_type === 'assignment.cancelled') await this.onAssignmentCancelled(event);
    else if (event.event_type === 'retention.purge_finished') await this.onPurgeFinished(event.tenant_id, event.aggregate_id);
    else if (event.event_type === 'auth.break_glass_used') await this.onBreakGlassUsed(event);
  };

  /** The attempt with its person, course and the person's manager (review emails, ADR-024). */
  private attemptFacts(tenantId: string, attemptId: string) {
    return this.db
      .selectFrom('attempts as t')
      .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .select(['t.id', 't.attempt_number', 't.status', 't.review_reason', 'u.full_name', 'u.manager_id', 'm.full_name as manager_name', 'c.title'])
      .where('t.id', '=', attemptId)
      .where('a.tenant_id', '=', tenantId)
      .executeTakeFirst();
  }

  /**
   * "Attempt needs your review" to the person's manager, once per attempt (Q7.7). People without a
   * manager go straight to L&D's queue; L&D gets no email (they use the "Waiting 3+ days" filter).
   */
  private async onAttemptFlagged(tenantId: string, attemptId: string): Promise<void> {
    const t = await this.attemptFacts(tenantId, attemptId);
    if (!t || !t.manager_id || (t.status !== 'NEEDS_REVIEW' && t.status !== 'VOIDED')) return;
    await this.queue({
      tenantId,
      userId: t.manager_id,
      template: 'REVIEW_NEEDED',
      dedupeKey: `review-needed:${attemptId}`,
      data: { managerName: t.manager_name ?? '', learnerName: t.full_name, courseTitle: t.title, attemptNumber: t.attempt_number, status: t.status, attemptId, reason: t.review_reason },
    });
  }

  /** "Work ready to grade" to the person's manager, once per attempt (ADR-025, Q7.10). No email to L&D. */
  private async onAttemptGrading(tenantId: string, attemptId: string): Promise<void> {
    const t = await this.attemptFacts(tenantId, attemptId);
    if (!t || !t.manager_id || t.status !== 'GRADING') return;
    await this.queue({
      tenantId,
      userId: t.manager_id,
      template: 'GRADING_NEEDED',
      dedupeKey: `grading-needed:${attemptId}`,
      data: { managerName: t.manager_name ?? '', learnerName: t.full_name, courseTitle: t.title, attemptNumber: t.attempt_number, attemptId },
    });
  }

  /** The manager is told when L&D changes a decision (spec 5.3), one email per override. */
  private async onReviewOverridden(tenantId: string, payload: { decisionId?: string }): Promise<void> {
    if (!payload.decisionId) return;
    const d = await this.db
      .selectFrom('review_decisions as d')
      .innerJoin('review_decisions as p', 'p.id', 'd.previous_decision_id')
      .innerJoin('users as by', 'by.id', 'd.decided_by')
      .select(['d.attempt_id', 'd.action', 'd.note', 'd.decided_by', 'p.action as previous_action', 'by.full_name as by_name', 'd.status_before'])
      .where('d.id', '=', payload.decisionId)
      .where('d.tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!d) return;
    const t = await this.attemptFacts(tenantId, d.attempt_id);
    if (!t || !t.manager_id || t.manager_id === d.decided_by) return;
    await this.queue({
      tenantId,
      userId: t.manager_id,
      template: 'REVIEW_OVERRIDDEN',
      dedupeKey: `review-overridden:${payload.decisionId}`,
      data: {
        managerName: t.manager_name ?? '',
        learnerName: t.full_name,
        courseTitle: t.title,
        attemptNumber: t.attempt_number,
        previousDecision: REVIEW_ACTION_LABELS[d.previous_action],
        newDecision: REVIEW_ACTION_LABELS[d.action],
        decidedByName: d.by_name,
        note: d.note,
        certificateRevoked: d.status_before === 'PASSED' && d.action !== 'APPROVE_PASS',
        attemptId: d.attempt_id,
      },
    });
  }

  private async onAssignmentCreated(tenantId: string, assignmentId: string): Promise<void> {
    const a = await this.db
      .selectFrom('assignments as a')
      .innerJoin('bundles as b', 'b.id', 'a.bundle_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .leftJoin('users as by', 'by.id', 'a.assigned_by_id')
      .select(['a.assignee_id', 'a.start_date', 'a.due_date', 'a.status', 'b.title as bundle_title', 'u.full_name', 'by.full_name as by_name', 'by.id as by_id'])
      .where('a.id', '=', assignmentId)
      .where('a.tenant_id', '=', tenantId)
      .where('a.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!a || a.status !== 'ACTIVE') return;
    const courses = await this.db
      .selectFrom('enrollments as e')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .select('c.title')
      .where('e.assignment_id', '=', assignmentId)
      .orderBy('c.title')
      .execute();
    await this.queue({
      tenantId,
      userId: a.assignee_id,
      template: 'ASSIGNMENT_CREATED',
      dedupeKey: `assignment.created:${assignmentId}`,
      data: {
        learnerName: a.full_name,
        bundleTitle: a.bundle_title,
        courses: courses.map((c) => c.title),
        startDate: a.start_date ? dateOnly(a.start_date) : null,
        dueDate: a.due_date ? dateOnly(a.due_date) : null,
        // Someone assigning training to themselves does not need to be told who did it.
        assignedByName: a.by_name && a.by_id !== a.assignee_id ? a.by_name : null,
      },
    });
  }

  /**
   * The learner is told the result of a review or grading: passed, not passed, or try again. Nothing about
   * integrity checks, a voided attempt or the reviewer's words. A decision L&D already changed is left to the
   * newer one; a change the learner would not notice (for example not passed to voided) sends nothing.
   */
  private async onReviewDecided(tenantId: string, payload: { decisionId?: string }): Promise<void> {
    if (!payload.decisionId) return;
    const d = await this.db
      .selectFrom('review_decisions as d')
      .innerJoin('attempts as t', 't.id', 'd.attempt_id')
      .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .select(['d.attempt_id', 'd.action', 'd.status_after', 't.attempt_number', 'e.status as enrollment_status', 'a.status as assignment_status', 'a.assignee_id', 'u.full_name', 'c.title'])
      .where('d.id', '=', payload.decisionId)
      .where('d.tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!d) return;
    const newer = await this.db.selectFrom('review_decisions').select('id').where('previous_decision_id', '=', payload.decisionId).executeTakeFirst();
    if (newer) return;
    const passed = d.status_after === 'PASSED';
    // Passed with another attempt: this one no longer matters to the learner.
    if (!passed && d.enrollment_status === 'PASSED') return;
    const canTryAgain = !passed && d.enrollment_status === 'IN_PROGRESS' && d.assignment_status === 'ACTIVE';
    const outcome = passed ? 'PASSED' : d.action === 'RETURN' ? 'RETURNED' : canTryAgain ? 'TRY_AGAIN' : 'NOT_PASSED';
    const key = `review-decided:${d.attempt_id}:`;
    const told = await this.db
      .selectFrom('email_notifications')
      .select('data')
      .where('tenant_id', '=', tenantId)
      .where('dedupe_key', 'like', `${key}%`)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    if (told && (told.data as unknown as TemplateData['REVIEW_DECIDED']).outcome === outcome) return;
    await this.queue({
      tenantId,
      userId: d.assignee_id,
      template: 'REVIEW_DECIDED',
      dedupeKey: `${key}${payload.decisionId}`,
      data: {
        learnerName: d.full_name,
        courseTitle: d.title,
        attemptNumber: d.attempt_number,
        outcome,
        canTryAgain,
        changed: !!told,
      },
    });
  }

  private assignmentFacts(tenantId: string, assignmentId: string) {
    return this.db
      .selectFrom('assignments as a')
      .innerJoin('bundles as b', 'b.id', 'a.bundle_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .select(['a.assignee_id', 'a.status', 'b.title as bundle_title', 'u.full_name'])
      .where('a.id', '=', assignmentId)
      .where('a.tenant_id', '=', tenantId)
      .where('a.deleted_at', 'is', null)
      .executeTakeFirst();
  }

  /**
   * New due date, start or hours. The email waits 10 minutes; later changes in that time are merged into it, so
   * it shows the first "before" and the last "after". Changed back in that time: nothing is sent.
   */
  private async onAssignmentUpdated(event: DomainEvent): Promise<void> {
    const { before, after } = event.payload as unknown as { before: AssignmentPlan; after: AssignmentPlan };
    const a = await this.assignmentFacts(event.tenant_id, event.aggregate_id);
    if (!a || a.status !== 'ACTIVE') return;
    const plan = (p: AssignmentPlan): AssignmentPlan => ({ startDate: p.startDate, dueDate: p.dueDate, hoursPerDay: p.hoursPerDay });
    const lastEventId = Number(event.id);
    const merged = await this.db.transaction().execute(async (tx) => {
      const rows = await tx
        .selectFrom('email_notifications')
        .select(['id', 'data', 'status', 'tries'])
        .where('tenant_id', '=', event.tenant_id)
        .where('dedupe_key', 'like', `assignment.changed:${event.aggregate_id}:%`)
        .forUpdate()
        .execute();
      const known = rows.map((r) => ({ ...r, data: r.data as unknown as TemplateData['ASSIGNMENT_CHANGED'] }));
      // The outbox may deliver an event twice.
      if (known.some((r) => r.data.lastEventId >= lastEventId)) return true;
      const waiting = known.find((r) => r.status === 'PENDING' && r.tries === 0);
      if (!waiting) return false;
      const data: TemplateData['ASSIGNMENT_CHANGED'] = { ...waiting.data, after: plan(after), lastEventId };
      const same = planChanges(data.before, data.after).length === 0;
      await tx
        .updateTable('email_notifications')
        .set({ data: JSON.stringify(data), ...(same ? { status: 'SKIPPED' as const, skip_reason: 'NO_LONGER_NEEDED' } : {}) })
        .where('id', '=', waiting.id)
        .execute();
      return true;
    });
    if (merged || planChanges(before, after).length === 0) return;
    await this.queue({
      tenantId: event.tenant_id,
      userId: a.assignee_id,
      template: 'ASSIGNMENT_CHANGED',
      dedupeKey: `assignment.changed:${event.aggregate_id}:${lastEventId}`,
      data: { learnerName: a.full_name, bundleTitle: a.bundle_title, before: plan(before), after: plan(after), lastEventId },
      sendAt: minutesFrom(this.now(), CHANGE_WAIT_MINUTES),
    });
  }

  /** Cancelled, or given to someone else (who gets the "new training" email). The reason stays in the app. */
  private async onAssignmentCancelled(event: DomainEvent): Promise<void> {
    const a = await this.assignmentFacts(event.tenant_id, event.aggregate_id);
    if (!a) return;
    await this.db
      .updateTable('email_notifications')
      .set({ status: 'SKIPPED', skip_reason: 'NO_LONGER_NEEDED' })
      .where('tenant_id', '=', event.tenant_id)
      .where('dedupe_key', 'like', `assignment.changed:${event.aggregate_id}:%`)
      .where('status', '=', 'PENDING')
      .execute();
    await this.queue({
      tenantId: event.tenant_id,
      userId: a.assignee_id,
      template: 'ASSIGNMENT_CANCELLED',
      dedupeKey: `assignment.cancelled:${event.aggregate_id}`,
      data: { learnerName: a.full_name, bundleTitle: a.bundle_title, reassigned: !!(event.payload as { replacedBy?: string | null }).replacedBy },
    });
  }

  /** The result of a data purge, to the person who started it. */
  private async onPurgeFinished(tenantId: string, jobId: string): Promise<void> {
    const j = await this.db
      .selectFrom('purge_jobs as j')
      .innerJoin('users as u', 'u.id', 'j.requested_by')
      .select(['j.requested_by', 'j.data_class', 'j.cutoff_date', 'j.status', 'j.deleted_row_count', 'j.archive_file_name', 'u.full_name'])
      .where('j.id', '=', jobId)
      .where('j.tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!j || (j.status !== 'COMPLETED' && j.status !== 'FAILED')) return;
    await this.queue({
      tenantId,
      userId: j.requested_by,
      template: 'PURGE_FINISHED',
      dedupeKey: `purge-finished:${jobId}`,
      data: {
        name: j.full_name,
        dataClass: RETENTION_DATA_CLASS_LABELS[j.data_class as RetentionDataClass] ?? j.data_class,
        cutoffDate: dateOnly(j.cutoff_date),
        completed: j.status === 'COMPLETED',
        deletedRows: Number(j.deleted_row_count ?? 0),
        archiveFileName: j.archive_file_name,
      },
    });
  }

  /** A security alert to every active Super Admin, the one who signed in included, at most once an hour each. */
  private async onBreakGlassUsed(event: DomainEvent): Promise<void> {
    const admin = await this.db.selectFrom('users').select('full_name').where('id', '=', event.aggregate_id).where('tenant_id', '=', event.tenant_id).executeTakeFirst();
    if (!admin) return;
    const superAdmins = await this.db
      .selectFrom('users as u')
      .innerJoin('user_roles as ur', 'ur.user_id', 'u.id')
      .innerJoin('roles as r', 'r.id', 'ur.role_id')
      .select(['u.id', 'u.full_name'])
      .distinct()
      .where('u.tenant_id', '=', event.tenant_id)
      .where('u.status', '=', 'ACTIVE')
      .where('u.deleted_at', 'is', null)
      .where('r.code', '=', 'SUPER_ADMIN')
      .where('ur.scope_type', '=', 'TENANT')
      .execute();
    const at = new Date(event.occurred_at);
    const zone = await companyTimeZone(this.db, event.tenant_id);
    const when = `${new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: zone }).format(at)} (${zone})`;
    for (const s of superAdmins) {
      await this.queue({
        tenantId: event.tenant_id,
        userId: s.id,
        template: 'BREAK_GLASS_USED',
        dedupeKey: `break-glass:${event.aggregate_id}:${at.toISOString().slice(0, 13)}:${s.id}`,
        data: { name: s.full_name, adminName: admin.full_name, at: when, ownAccount: s.id === event.aggregate_id },
      });
    }
  }

  private async onCertificateIssued(tenantId: string, certificateId: string): Promise<void> {
    const c = await this.db
      .selectFrom('certificates as c')
      .innerJoin('users as u', 'u.id', 'c.user_id')
      .innerJoin('courses as co', 'co.id', 'c.course_id')
      .select(['c.user_id', 'c.verification_url', 'c.expires_at', 'c.revoked_at', 'u.full_name', 'co.title'])
      .where('c.id', '=', certificateId)
      .where('c.tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!c || c.revoked_at) return;
    await this.queue({
      tenantId,
      userId: c.user_id,
      template: 'CERTIFICATE_ISSUED',
      dedupeKey: `certificate.issued:${certificateId}`,
      data: { learnerName: c.full_name, courseTitle: c.title, verificationUrl: c.verification_url, expiresAt: c.expires_at ? companyDateOf(c.expires_at, await companyTimeZone(this.db, tenantId)) : null },
    });
  }

  /**
   * The daily check (run hourly; dedupe keys make each email go once): "due soon" when an active
   * assignment with unfinished courses is due in 1 to 3 days, and "overdue" the day after the due date
   * (caught up for a week), to the learner and, as a separate email, to their manager. Dates are company
   * dates: "today" is today in each company's time zone (ADR-030).
   */
  async queueDueDateReminders(): Promise<{ dueSoon: number; overdue: number }> {
    const total = { dueSoon: 0, overdue: 0 };
    const tenants = await this.db.selectFrom('tenants').select('id').execute();
    for (const t of tenants) {
      const r = await this.queueDueDateRemindersFor(t.id, todayInZone(await companyTimeZone(this.db, t.id), this.now()));
      total.dueSoon += r.dueSoon;
      total.overdue += r.overdue;
    }
    return total;
  }

  private async queueDueDateRemindersFor(tenantId: string, today: string): Promise<{ dueSoon: number; overdue: number }> {
    const rows = await this.db
      .selectFrom('assignments as a')
      .innerJoin('bundles as b', 'b.id', 'a.bundle_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .innerJoin('enrollments as e', 'e.assignment_id', 'a.id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .select(['a.id', 'a.tenant_id', 'a.assignee_id', 'a.due_date', 'a.created_at', 'b.title as bundle_title', 'u.full_name', 'u.manager_id', 'c.title as course_title'])
      .where('a.tenant_id', '=', tenantId)
      .where('a.status', '=', 'ACTIVE')
      .where('a.deleted_at', 'is', null)
      .where('a.due_date', '>=', addDays(today, -OVERDUE_CATCH_UP_DAYS))
      .where('a.due_date', '<=', addDays(today, DUE_SOON_DAYS))
      .where('a.due_date', '!=', today)
      .where('e.status', '!=', 'PASSED')
      .orderBy('a.id')
      .orderBy('c.title')
      .execute();
    const byAssignment = new Map<string, { row: (typeof rows)[number]; courses: string[] }>();
    for (const r of rows) {
      const entry = byAssignment.get(r.id) ?? { row: r, courses: [] };
      entry.courses.push(r.course_title);
      byAssignment.set(r.id, entry);
    }
    const managerIds = [...new Set(rows.map((r) => r.manager_id).filter((m): m is string => m !== null))];
    const managers = new Map(
      managerIds.length === 0 ? [] : (await this.db.selectFrom('users').select(['id', 'full_name']).where('id', 'in', managerIds).execute()).map((m) => [m.id, m.full_name]),
    );
    let dueSoon = 0;
    let overdue = 0;
    for (const { row: r, courses } of byAssignment.values()) {
      const due = dateOnly(r.due_date!);
      const base = { learnerName: r.full_name, bundleTitle: r.bundle_title, dueDate: due, coursesLeft: courses };
      if (due > today) {
        // Assigned today already got the "new training" email with the due date in it.
        if (companyDateOf(r.created_at, await companyTimeZone(this.db, tenantId)) >= today) continue;
        if ((await this.queue({ tenantId: r.tenant_id, userId: r.assignee_id, template: 'DUE_SOON', dedupeKey: `due-soon:${r.id}`, data: base })) !== 'duplicate') dueSoon++;
        continue;
      }
      if ((await this.queue({ tenantId: r.tenant_id, userId: r.assignee_id, template: 'OVERDUE', dedupeKey: `overdue:${r.id}`, data: base })) !== 'duplicate') overdue++;
      if (r.manager_id && r.manager_id !== r.assignee_id) {
        await this.queue({
          tenantId: r.tenant_id,
          userId: r.manager_id,
          template: 'OVERDUE_MANAGER',
          dedupeKey: `overdue-manager:${r.id}`,
          data: { ...base, managerName: managers.get(r.manager_id) ?? '' },
        });
      }
    }
    return { dueSoon, overdue };
  }

  /** Tries made in the last minute, across all companies (one relay). */
  private async triesLastMinute(): Promise<number> {
    const r = await this.db
      .selectFrom('email_notifications')
      .select(sql<number>`COUNT(*)`.as('n'))
      .where('last_attempt_at', '>', minutesFrom(this.now(), -1))
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /**
   * Sends pending emails that are due, at most MAIL_MAX_PER_MINUTE tries a minute. A failed try waits
   * 1, 5, 15 then 40 minutes; after the fifth the email is FAILED. If email was turned off, pending
   * emails are SKIPPED. Returns the number of emails tried.
   */
  async sendDue(): Promise<number> {
    const now = this.now();
    if (!this.enabled) {
      await this.db
        .updateTable('email_notifications')
        .set({ status: 'SKIPPED', skip_reason: 'EMAIL_OFF' })
        .where('status', '=', 'PENDING')
        .execute();
      return 0;
    }
    const budget = this.opts.maxPerMinute - (await this.triesLastMinute());
    if (budget <= 0) return 0;
    const claimed = await this.db.transaction().execute(async (tx) => {
      const rows = await tx
        .selectFrom('email_notifications')
        .select(['id', 'tenant_id', 'user_id', 'template', 'data', 'tries'])
        .where('status', '=', 'PENDING')
        .where('next_attempt_at', '<=', now)
        .orderBy('next_attempt_at')
        .orderBy('id')
        .limit(budget)
        .forUpdate()
        .skipLocked()
        .execute();
      if (rows.length > 0) {
        await tx
          .updateTable('email_notifications')
          .set({ tries: sql`tries + 1`, last_attempt_at: now, next_attempt_at: minutesFrom(now, CLAIM_LEASE_MINUTES) })
          .where('id', 'in', rows.map((r) => r.id))
          .execute();
      }
      return rows.map((r) => ({ ...r, tries: r.tries + 1 }));
    });
    for (const row of claimed) {
      const user = await this.recipient(row.tenant_id, row.user_id);
      const skip = this.skipReason(user, row.template as EmailTemplate);
      if (skip) {
        await this.db.updateTable('email_notifications').set({ status: 'SKIPPED', skip_reason: skip }).where('id', '=', row.id).execute();
        continue;
      }
      try {
        const email = renderEmail(row.template as EmailTemplate, row.data as never, this.opts.appBaseUrl);
        await this.transport!.send({ to: user!.email, ...email });
        await this.db.updateTable('email_notifications').set({ status: 'SENT', sent_at: this.now(), last_error: null }).where('id', '=', row.id).execute();
      } catch (err) {
        const delay = emailRetryDelayMinutes(row.tries);
        await this.db
          .updateTable('email_notifications')
          .set({
            status: delay === null ? 'FAILED' : 'PENDING',
            next_attempt_at: minutesFrom(this.now(), delay ?? 0),
            last_error: shortMailError(err, this.opts.secrets),
          })
          .where('id', '=', row.id)
          .execute();
      }
    }
    return claimed.length;
  }

  /**
   * Sends a test email to the given person straight away (no retries) and records it. The caller checks
   * that email is on.
   */
  async sendTest(tenantId: string, userId: string): Promise<{ status: 'SENT' | 'FAILED'; to: string; error: string | null }> {
    const user = await this.db.selectFrom('users').select(['email', 'full_name']).where('id', '=', userId).where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
    const id = newId();
    const now = this.now();
    const data: TemplateData['TEST'] = { name: user.full_name };
    await this.db
      .insertInto('email_notifications')
      .values({ id, tenant_id: tenantId, user_id: userId, template: 'TEST', dedupe_key: `test:${id}`, data: JSON.stringify(data), status: 'PENDING', tries: 1, last_attempt_at: now, next_attempt_at: minutesFrom(now, CLAIM_LEASE_MINUTES) })
      .execute();
    try {
      if (!this.transport) throw new Error('Email is off');
      await this.transport.send({ to: user.email, ...renderEmail('TEST', data, this.opts.appBaseUrl) });
      await this.db.updateTable('email_notifications').set({ status: 'SENT', sent_at: this.now() }).where('id', '=', id).execute();
      return { status: 'SENT', to: user.email, error: null };
    } catch (err) {
      const error = shortMailError(err, this.opts.secrets);
      await this.db.updateTable('email_notifications').set({ status: 'FAILED', last_error: error }).where('id', '=', id).execute();
      return { status: 'FAILED', to: user.email, error };
    }
  }
}
