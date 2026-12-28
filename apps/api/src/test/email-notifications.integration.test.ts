import type { NestExpressApplication } from '@nestjs/platform-express';
import type { BundleSummary, EmailStatusResponse, LearnerAttempt, NotificationSettings } from '@skillforge/shared';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { EmailNotifier } from '../modules/notifications/email-notifier';
import type { MailTransport, OutgoingEmail } from '../modules/notifications/mail-transport';
import { relayBatch } from '../worker/outbox-relay';
import { pdf as pdfFile } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR, testConfig } from './helpers';
import { enroll, mcq, publishCourse } from './learning-fixtures';

const BASE = 'https://skillforge.skillforge.test';
const SMTP_PASSWORD = 'relay-password-for-tests';

/** Records emails instead of sending them; can be told to fail. No network. */
class FakeTransport implements MailTransport {
  sent: OutgoingEmail[] = [];
  failWith: Error | null = null;
  async send(email: OutgoingEmail) {
    if (this.failWith) throw this.failWith;
    this.sent.push(email);
  }
}

describe('email notifications (ADR-021)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let bundles: BundleSummary[];
  let fake: FakeTransport;
  let clock: Date;

  const notifier = (opts: { enabled?: boolean; maxPerMinute?: number } = {}) =>
    new EmailNotifier(db, { enabled: opts.enabled ?? true, appBaseUrl: BASE, maxPerMinute: opts.maxPerMinute ?? 20, secrets: [SMTP_PASSWORD] }, opts.enabled === false ? null : fake, () => clock);
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const rows = () => db.selectFrom('email_notifications').selectAll().orderBy('created_at').orderBy('id').execute();
  const emailOf = async (id: string) => (await db.selectFrom('users').select('email').where('id', '=', id).executeTakeFirstOrThrow()).email;
  const later = (ms: number) => (clock = new Date(clock.getTime() + ms));

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'manager.eng', 'ravi', 'priya']) tokens[who] = (await login(app, who)).token;
    bundles = (await http().get('/api/v1/bundles').set(as('manager.eng')).expect(200)).body;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await db.deleteFrom('email_notifications').execute();
    await db.updateTable('domain_events').set({ published_at: new Date() }).where('published_at', 'is', null).execute();
    fake = new FakeTransport();
    clock = new Date('2030-06-10T08:00:00Z');
  });

  /** An assignment of the given bundle with one enrollment per course, straight into the database. */
  const addAssignment = async (userId: string, dueDate: string, opts: { passed?: boolean; bundleKey?: string } = {}) => {
    const bundle = bundles.find((b) => b.title.startsWith(opts.bundleKey ?? 'AI-TOOL-USAGE'))!;
    const id = newId();
    await db
      .insertInto('assignments')
      .values({ id, tenant_id: tenantId, assignee_id: userId, assigned_by_id: users.mgrEng!, bundle_id: bundle.id, reason: 'SKILL_GAP', start_date: '2030-06-01', due_date: dueDate })
      .execute();
    for (const c of bundle.courses) {
      const v = await db.selectFrom('courses').select('current_version_id').where('id', '=', c.id).executeTakeFirstOrThrow();
      await db
        .insertInto('enrollments')
        .values({ id: newId(), assignment_id: id, course_id: c.id, course_version_id: v.current_version_id!, status: opts.passed ? 'PASSED' : 'NOT_STARTED' })
        .execute();
    }
    return id;
  };

  it('turns a new assignment into one email to the learner, once, however often the event is relayed', async () => {
    const res = await http()
      .post('/api/v1/assignments')
      .set(as('manager.eng'))
      .send({ assigneeIds: [users.kiran!], bundleId: bundles.find((b) => b.title.startsWith('AI-TOOL-USAGE'))!.id, reason: 'BENCH', startDate: '2026-12-15', dueDate: '2027-01-29', hoursPerDay: 4 })
      .expect(201);
    const [assignmentId] = res.body.assignmentIds as string[];
    const n = notifier();
    expect(await relayBatch(db, [n.handleEvent])).toBeGreaterThan(0);
    // The relay delivers at least once: the same event again must not queue a second email.
    const event = await db.selectFrom('domain_events').selectAll().where('event_type', '=', 'assignment.created').orderBy('id', 'desc').executeTakeFirstOrThrow();
    await n.handleEvent(event);
    const queued = await rows();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ template: 'ASSIGNMENT_CREATED', status: 'PENDING', user_id: users.kiran, dedupe_key: `assignment.created:${assignmentId}` });

    expect(await n.sendDue()).toBe(1);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.to).toBe(await emailOf(users.kiran!));
    expect(fake.sent[0]!.subject).toBe('New training for you: AI-TOOL-USAGE · AI Tools at Work');
    expect(fake.sent[0]!.text).toContain('MARCUS REID assigned new training to you');
    expect(fake.sent[0]!.text).toContain('Please finish by Friday, January 29, 2027.');
    expect(fake.sent[0]!.text).toContain(`${BASE}/my-learning`);
    const [sent] = await rows();
    expect(sent).toMatchObject({ status: 'SENT', tries: 1 });
    expect(sent!.sent_at).not.toBeNull();
    expect(await n.sendDue()).toBe(0);
    expect(fake.sent).toHaveLength(1);
  });

  it('records emails as skipped (email off) and sends nothing when email is off', async () => {
    const off = notifier({ enabled: false });
    expect(off.enabled).toBe(false);
    expect(await off.queue({ tenantId, userId: users.ravi!, template: 'TEST', dedupeKey: 'off-1', data: { name: 'Ravi' } })).toBe('skipped');
    expect(await off.sendDue()).toBe(0);
    expect(await rows()).toMatchObject([{ status: 'SKIPPED', skip_reason: 'EMAIL_OFF' }]);

    // Pending emails left over when email is turned off are skipped too, not sent later.
    await notifier().queue({ tenantId, userId: users.ravi!, template: 'TEST', dedupeKey: 'off-2', data: { name: 'Ravi' } });
    await off.sendDue();
    expect((await rows()).map((r) => r.status)).toEqual(['SKIPPED', 'SKIPPED']);
    expect(fake.sent).toHaveLength(0);
  });

  it('never emails people who are offboarded or suspended, even when they change after the email was queued', async () => {
    const n = notifier();
    await db.updateTable('users').set({ status: 'OFFBOARDED' }).where('id', '=', users.omar!).execute();
    try {
      expect(await n.queue({ tenantId, userId: users.omar!, template: 'TEST', dedupeKey: 'gone', data: { name: 'Omar' } })).toBe('skipped');
      expect(await n.queue({ tenantId, userId: users.nina!, template: 'TEST', dedupeKey: 'later-suspended', data: { name: 'Nina' } })).toBe('queued');
      await db.updateTable('users').set({ status: 'SUSPENDED' }).where('id', '=', users.nina!).execute();
      await n.sendDue();
      expect(fake.sent).toHaveLength(0);
      expect((await rows()).map((r) => [r.status, r.skip_reason])).toEqual([
        ['SKIPPED', 'INACTIVE'],
        ['SKIPPED', 'INACTIVE'],
      ]);
    } finally {
      await db.updateTable('users').set({ status: 'ACTIVE' }).where('id', 'in', [users.omar!, users.nina!]).execute();
    }
  });

  it('lets each person turn their own training emails off and on, audited, and respects it', async () => {
    expect((await http().get('/api/v1/my/notification-settings').set(as('ravi')).expect(200)).body).toEqual({ emailTraining: true, emailEnabled: false });
    const off = (await http().put('/api/v1/my/notification-settings').set(as('ravi')).send({ emailTraining: false }).expect(200)).body as NotificationSettings;
    expect(off.emailTraining).toBe(false);
    await http().put('/api/v1/my/notification-settings').set(as('ravi')).send({ emailTraining: 'no' }).expect(400);
    const audit = await db.selectFrom('audit_logs').select(['actor_id', 'resource_id', 'details']).where('action', '=', 'user.notification_settings').execute();
    expect(audit).toEqual([{ actor_id: users.ravi, resource_id: users.ravi, details: { emailTraining: { before: true, after: false } } }]);

    const n = notifier();
    expect(await n.queue({ tenantId, userId: users.ravi!, template: 'TEST', dedupeKey: 'opted-out', data: { name: 'Ravi' } })).toBe('skipped');
    expect(await rows()).toMatchObject([{ status: 'SKIPPED', skip_reason: 'OPTED_OUT' }]);

    await http().put('/api/v1/my/notification-settings').set(as('ravi')).send({ emailTraining: true }).expect(200);
    expect(await n.queue({ tenantId, userId: users.ravi!, template: 'TEST', dedupeKey: 'opted-in', data: { name: 'Ravi' } })).toBe('queued');
  });

  it('retries a failed email after 1, 5, 15 and 40 minutes, then marks it failed, keeping only a short reason without the password', async () => {
    const n = notifier();
    fake.failWith = Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535, response: `535 Authentication failed for ${SMTP_PASSWORD}` });
    await n.queue({ tenantId, userId: users.priya!, template: 'TEST', dedupeKey: 'retry', data: { name: 'Priya' } });
    const waits: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await n.sendDue()).toBe(1);
      const [r] = await rows();
      expect(r!.tries).toBe(attempt);
      expect(r!.last_error).toContain('EAUTH 535');
      expect(r!.last_error).not.toContain(SMTP_PASSWORD);
      if (attempt < 5) {
        expect(r!.status).toBe('PENDING');
        const wait = Math.round((new Date(r!.next_attempt_at).getTime() - clock.getTime()) / 60_000);
        waits.push(wait);
        later(wait * 60_000 - 1000);
        expect(await n.sendDue()).toBe(0); // not before its time
        later(1000);
      } else {
        expect(r!.status).toBe('FAILED');
      }
    }
    expect(waits).toEqual([1, 5, 15, 40]);
    later(24 * 3600_000);
    expect(await n.sendDue()).toBe(0);
  });

  it('sends at most MAIL_MAX_PER_MINUTE a minute', async () => {
    const n = notifier({ maxPerMinute: 3 });
    for (let i = 0; i < 5; i++) await n.queue({ tenantId, userId: users.priya!, template: 'TEST', dedupeKey: `batch-${i}`, data: { name: 'Priya' } });
    expect(await n.sendDue()).toBe(3);
    expect(await n.sendDue()).toBe(0);
    later(61_000);
    expect(await n.sendDue()).toBe(2);
    expect(fake.sent).toHaveLength(5);
  });

  it('sends "due soon" and "overdue" once each, with a separate copy to the manager for overdue', async () => {
    const soon = await addAssignment(users.priya!, '2030-06-12');
    const late = await addAssignment(users.tomas!, '2030-06-09');
    await addAssignment(users.kiran!, '2030-06-09', { passed: true }); // finished: no email
    await addAssignment(users.ravi!, '2030-05-20'); // overdue for too long: no catch-up email
    await addAssignment(users.ravi!, '2030-06-20'); // not due soon yet
    await addAssignment(users.ravi!, '2030-06-10'); // due today: neither soon nor overdue yet
    await db.updateTable('users').set({ email_notifications: 0 }).where('id', '=', users.mgrEng!).execute();
    try {
      const n = notifier();
      expect(await n.queueDueDateReminders()).toEqual({ dueSoon: 1, overdue: 1 });
      expect(await n.queueDueDateReminders()).toEqual({ dueSoon: 0, overdue: 0 });
      const r = await rows();
      expect(r.map((x) => [x.template, x.user_id, x.dedupe_key, x.status, x.skip_reason]).sort()).toEqual(
        [
          ['DUE_SOON', users.priya, `due-soon:${soon}`, 'PENDING', null],
          ['OVERDUE', users.tomas, `overdue:${late}`, 'PENDING', null],
          // The manager's copy follows the manager's own setting.
          ['OVERDUE_MANAGER', users.mgrEng, `overdue-manager:${late}`, 'SKIPPED', 'OPTED_OUT'],
        ].sort(),
      );
      await n.sendDue();
      expect(fake.sent.map((e) => e.subject).sort()).toEqual(
        ['Overdue: AI-TOOL-USAGE · AI Tools at Work was due on Sunday, June 9, 2030', 'Reminder: AI-TOOL-USAGE · AI Tools at Work is due on Wednesday, June 12, 2030'].sort(),
      );

      await db.deleteFrom('email_notifications').execute();
      await db.updateTable('users').set({ email_notifications: 1 }).where('id', '=', users.mgrEng!).execute();
      await n.queueDueDateReminders();
      const manager = (await rows()).find((x) => x.template === 'OVERDUE_MANAGER')!;
      expect(manager.status).toBe('PENDING');
      fake.sent = [];
      await n.sendDue();
      const copy = fake.sent.find((e) => e.to === `manager.eng@skillforge.test`)!;
      expect(copy.subject).toBe("TOMAS LINDQVIST's training is overdue: AI-TOOL-USAGE · AI Tools at Work");
      expect(copy.text).toContain(`${BASE}/matrix`);
    } finally {
      await db.updateTable('users').set({ email_notifications: 1 }).where('id', '=', users.mgrEng!).execute();
      await db.updateTable('assignments').set({ status: 'CANCELLED' }).where('due_date', '>=', '2030-01-01').execute();
    }
  });

  describe('changed, cancelled and reassigned training', () => {
    const post = (who: string, path: string, body: object) => http().post(`/api/v1/assignments${path}`).set(as(who)).send(body);
    const assign = async (assignee: string) => {
      const res = await post('manager.eng', '', {
        assigneeIds: [assignee], bundleId: bundles.find((b) => b.title.startsWith('AI-TOOL-USAGE'))!.id, reason: 'BENCH', startDate: '2027-02-01', dueDate: '2027-04-30', hoursPerDay: 2,
      }).expect(201);
      const id = res.body.assignmentIds[0] as string;
      await db.updateTable('domain_events').set({ published_at: new Date() }).where('published_at', 'is', null).execute();
      return id;
    };
    const change = (id: string, body: object) => post('manager.eng', `/${id}/change`, body).expect(200);

    it('puts changes made within 10 minutes in one email, and sends none when they cancel out', async () => {
      const n = notifier();
      const id = await assign(users.tomas!);
      await change(id, { dueDate: '2027-05-14' });
      await relayBatch(db, [n.handleEvent]);
      expect(await n.sendDue()).toBe(0);
      later(5 * 60_000);
      await change(id, { dueDate: '2027-05-28', hoursPerDay: 3 });
      await relayBatch(db, [n.handleEvent]);
      for (const e of await db.selectFrom('domain_events').selectAll().where('event_type', '=', 'assignment.updated').where('aggregate_id', '=', id).orderBy('id').execute()) await n.handleEvent(e);
      expect(await rows()).toHaveLength(1);
      later(5 * 60_000);
      expect(await n.sendDue()).toBe(1);
      expect(fake.sent[0]!.to).toBe(await emailOf(users.tomas!));
      expect(fake.sent[0]!.text).toContain('- Due date: Friday, May 28, 2027 (was Friday, April 30, 2027)\n- Hours per day: 3 (was 2)');

      await change(id, { dueDate: '2027-06-11' });
      await change(id, { dueDate: '2027-05-28' });
      await relayBatch(db, [n.handleEvent]);
      later(11 * 60_000);
      expect(await n.sendDue()).toBe(0);
      expect((await rows()).map((r) => [r.status, r.skip_reason]).sort()).toEqual([['SENT', null], ['SKIPPED', 'NO_LONGER_NEEDED']]);
    });

    it('tells the learner once when training is cancelled, without the reason, and drops a change that was waiting', async () => {
      const n = notifier();
      const id = await assign(users.priya!);
      await change(id, { dueDate: '2027-05-14' });
      await relayBatch(db, [n.handleEvent]);
      await post('manager.eng', `/${id}/cancel`, { reason: 'Private note about a project' }).expect(200);
      await relayBatch(db, [n.handleEvent]);
      later(11 * 60_000);
      expect(await n.sendDue()).toBe(1);
      expect(fake.sent[0]!.subject).toBe('Training cancelled: AI-TOOL-USAGE · AI Tools at Work');
      expect(JSON.stringify(await rows()) + fake.sent[0]!.text).not.toContain('Private note');
      expect((await rows()).find((r) => r.template === 'ASSIGNMENT_CHANGED')).toMatchObject({ status: 'SKIPPED', skip_reason: 'NO_LONGER_NEEDED' });
    });

    it('on reassign tells the first person it moved, without a name, and sends the new person the usual email', async () => {
      const n = notifier();
      const id = await assign(users.priya!);
      await post('manager.eng', `/${id}/reassign`, { assigneeId: users.tomas, reason: 'Moved to another project' }).expect(200);
      await relayBatch(db, [n.handleEvent]);
      await n.sendDue();
      const mail = async (who: string) => { const to = await emailOf(users[who]!); return fake.sent.filter((e) => e.to === to); };
      expect((await mail('tomas')).map((e) => e.subject)).toEqual(['New training for you: AI-TOOL-USAGE · AI Tools at Work']);
      const [old, ...rest] = await mail('priya');
      expect(rest).toEqual([]);
      expect(old!.text).toContain('was given to someone else');
      expect(old!.text).not.toMatch(/tomas/i);
    });

    it('does not email someone about training cancelled because they left', async () => {
      const n = notifier();
      await assign(users.kiran!);
      await http().post(`/api/v1/people/${users.kiran}/offboard`).set(as('admin')).send({ reason: 'Left the company' }).expect(200);
      await relayBatch(db, [n.handleEvent]);
      await n.sendDue();
      expect(fake.sent).toHaveLength(0);
      const all = await rows();
      expect(all.length).toBeGreaterThan(0);
      expect(all.every((r) => r.template === 'ASSIGNMENT_CANCELLED' && r.skip_reason === 'INACTIVE')).toBe(true);
    });
  });

  it('emails the learner the verification link when a certificate is issued', async () => {
    const quiz = await publishCourse(app, tokens.lnd!, {
      title: 'Email Quiz <Basics>',
      files: [{ body: pdfFile(7), name: 'Email.pdf', role: 'SUPPLEMENTAL' }],
      questions: [mcq('Check the sender')],
      test: { shuffle: false, revealRule: 'AFTER_PASS_OR_LAST', hintsAllowed: false },
      passingScore: 50,
      certificate: { enabled: true, validMonths: 12 },
    });
    const enrollmentId = await enroll(db, { tenantId, userId: users.priya!, byUserId: users.mgrEng!, courseId: quiz.courseId });
    const a = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as('priya')).expect(201)).body as LearnerAttempt;
    for (const q of a.questions) await http().put(`/api/v1/my/attempts/${a.id}/answers/${q.key}`).set(as('priya')).send({ optionIds: ['a'] }).expect(200);
    await http().post(`/api/v1/my/attempts/${a.id}/submit`).set(as('priya')).expect(200);

    const n = notifier();
    await relayBatch(db, [n.handleEvent]);
    const cert = await db.selectFrom('certificates').select(['id', 'verification_url']).where('enrollment_id', '=', enrollmentId).executeTakeFirstOrThrow();
    expect(await rows()).toMatchObject([{ template: 'CERTIFICATE_ISSUED', user_id: users.priya, dedupe_key: `certificate.issued:${cert.id}` }]);
    await n.sendDue();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.subject).toBe('Your certificate: Email Quiz <Basics>');
    expect(fake.sent[0]!.text).toContain(cert.verification_url);
    expect(fake.sent[0]!.html).toContain('Email Quiz &lt;Basics&gt;');
  });

  describe('admin panel and test email', () => {
    it('shows email off and the latest emails to the Super Admin only', async () => {
      await notifier().queue({ tenantId, userId: users.priya!, template: 'TEST', dedupeKey: 'panel', data: { name: 'Priya' } });
      const body = (await http().get('/api/v1/admin/email').set(as('admin')).expect(200)).body as EmailStatusResponse;
      expect(body.enabled).toBe(false);
      expect(body.settings).toMatchObject({ host: null, port: 587, secure: false, from: null, signsIn: false, maxPerMinute: 20 });
      expect(body.recent).toHaveLength(1);
      expect(body.recent[0]).toMatchObject({ template: 'TEST', status: 'PENDING', recipient: { id: users.priya, fullName: 'PRIYA MEHRA DESAI' } });
      expect(body.last7Days.PENDING).toBe(1);
      await http().get('/api/v1/admin/email').set(as('lnd')).expect(403);
      await http().get('/api/v1/admin/email').set(as('manager.eng')).expect(403);
      await http().post('/api/v1/admin/email/test').set(as('manager.eng')).expect(403);
      const off = await http().post('/api/v1/admin/email/test').set(as('admin')).expect(422);
      expect(off.body.error.code).toBe('EMAIL_OFF');
    });

    it('sends a test email to the signed-in admin, audited, and never shows the password', async () => {
      const onApp = await bootApp(testConfig({ SMTP_HOST: 'smtp-relay.skillforge.test', SMTP_USER: 'relay-user', SMTP_PASSWORD, MAIL_FROM: 'SkillForge <skillforge@skillforge.test>' }));
      try {
        onApp.get(EmailNotifier).transport = fake;
        const admin = (await login(onApp, 'admin')).token;
        const ok = await request(onApp.getHttpServer()).post('/api/v1/admin/email/test').set('authorization', `Bearer ${admin}`).expect(200);
        expect(ok.body).toEqual({ status: 'SENT', to: 'admin@skillforge.test', error: null });
        expect(fake.sent[0]).toMatchObject({ to: 'admin@skillforge.test', subject: 'SkillForge test email' });

        fake.failWith = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNECTION' });
        const failed = await request(onApp.getHttpServer()).post('/api/v1/admin/email/test').set('authorization', `Bearer ${admin}`).expect(200);
        expect(failed.body).toMatchObject({ status: 'FAILED', error: 'ECONNECTION connect ECONNREFUSED' });

        const audits = await db.selectFrom('audit_logs').select(['details']).where('action', '=', 'email.test').orderBy('id').execute();
        expect(audits.map((a) => (a.details as { status: string }).status)).toEqual(['SENT', 'FAILED']);

        const panel = await request(onApp.getHttpServer()).get('/api/v1/admin/email').set('authorization', `Bearer ${admin}`).expect(200);
        expect(panel.body).toMatchObject({ enabled: true, settings: { host: 'smtp-relay.skillforge.test', signsIn: true, from: 'SkillForge <skillforge@skillforge.test>' } });
        expect(JSON.stringify(panel.body)).not.toContain(SMTP_PASSWORD);
        expect(JSON.stringify(panel.body)).not.toContain('relay-user');
        expect((panel.body as EmailStatusResponse).recent.slice(0, 2).map((r) => r.status)).toEqual(['FAILED', 'SENT']);
      } finally {
        await onApp.close();
      }
    });
  });
});
