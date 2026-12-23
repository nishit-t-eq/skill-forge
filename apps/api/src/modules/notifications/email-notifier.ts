import { addDays, emailRetryDelayMinutes, REVIEW_ACTION_LABELS, type EmailSkipReason, type EmailTemplate } from '@skillforge/shared';
import { sql } from 'kysely';
import type { AppConfig } from '../../config/config';
import type { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { DomainEvent } from '../../worker/outbox-relay';
import { renderEmail, type TemplateData } from './email-templates';
import { shortMailError, smtpTransport, type MailTransport } from './mail-transport';
import { clock } from '../../common/clock';
import { companyDateOf, companyTimeZone, todayInZone } from '../../common/company-time';

/** How long a claimed email is held by one worker before another may try it (crash safety). */
const CLAIM_LEASE_MINUTES = 10;
/** Overdue emails are caught up for this many days after the due date (worker was down on the day). */
const OVERDUE_CATCH_UP_DAYS = 7;
/** "Due soon" goes when the due date is this many days away or fewer. */
export const DUE_SOON_DAYS = 3;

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

  private skipReason(user: Recipient | undefined): EmailSkipReason | null {
    if (!this.enabled) return 'EMAIL_OFF';
    if (!user || user.status !== 'ACTIVE' || user.deleted_at !== null) return 'INACTIVE';
    if (!user.email.trim()) return 'NO_EMAIL';
    if (!user.email_notifications) return 'OPTED_OUT';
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
  async queue<T extends EmailTemplate>(input: { tenantId: string; userId: string; template: T; dedupeKey: string; data: TemplateData[T] }): Promise<QueueResult> {
    const user = await this.recipient(input.tenantId, input.userId);
    if (!user) return 'no-user';
    const skip = this.skipReason(user);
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
          next_attempt_at: this.now(),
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
      const skip = this.skipReason(user);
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
