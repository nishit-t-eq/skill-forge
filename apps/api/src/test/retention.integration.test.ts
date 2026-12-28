import type { NestExpressApplication } from '@nestjs/platform-express';
import { monthsBefore, purgePhrase, retentionCutoff, type PurgeJobItem, type PurgeReceipt, type RetentionPreview } from '@skillforge/shared';
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { hashPassword } from '../modules/iam/password-hash';
import { appendEvent, verifyChain } from '../modules/learning/attempt-events';
import { archivePath } from '../modules/retention/retention-archive';
import { DATA_CLASSES } from '../modules/retention/retention-classes';
import { EmailNotifier } from '../modules/notifications/email-notifier';
import { failStalePurges, runNextPurge } from '../modules/retention/purge-runner';
import { pdf as pdfFile } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR } from './helpers';
import { publishCourse } from './learning-fixtures';
import { clock } from '../common/clock';

const PASSWORD = 'Retention-check-2026!';
const OLD = new Date('2015-03-01T10:00:00Z');
const today = () => clock.now().toISOString().slice(0, 10);

describe('retention console (ADR-022)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let enrollment: { id: string; versionId: string };

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const run = (batchRows = 2000) => runNextPurge(db, { filesRoot: TEST_FILE_DIR, batchRows, pauseMs: 0 });
  const audits = (action: string) =>
    db.selectFrom('audit_logs').selectAll().where('action', '=', action).orderBy('id', 'desc').execute();
  const purgeBody = (dataClass: string, window: string, extra: Record<string, unknown> = {}) => {
    const cutoffDate = retentionCutoff(window as '5y', today());
    return { dataClass, window, cutoffDate, phrase: purgePhrase(dataClass as 'audit_logs', cutoffDate), acknowledged: true, password: PASSWORD, ...extra };
  };

  /** The email the purge's end queues for the person who started it (TD-30). */
  const finishedMail = async (jobId: string) => {
    const event = await db.selectFrom('domain_events').selectAll().where('event_type', '=', 'retention.purge_finished').where('aggregate_id', '=', jobId).executeTakeFirstOrThrow();
    await new EmailNotifier(db, { enabled: true, appBaseUrl: 'https://skillforge.skillforge.test', maxPerMinute: 20, secrets: [] }, { send: async () => undefined }).handleEvent(event);
    return db.selectFrom('email_notifications').select(['user_id', 'template', 'status', 'data']).where('dedupe_key', '=', `purge-finished:${jobId}`).executeTakeFirstOrThrow();
  };

  /** A finished (or running) attempt with a real hash chain of `events` events, all at `at`. */
  const addAttempt = async (status: 'PASSED' | 'FAILED' | 'IN_PROGRESS', events: number, at = OLD, lateEventAt?: Date) => {
    const id = newId();
    const n = (await db.selectFrom('attempts').select(sql<number>`COUNT(*)`.as('n')).where('enrollment_id', '=', enrollment.id).executeTakeFirstOrThrow()).n;
    await db
      .insertInto('attempts')
      .values({
        id,
        enrollment_id: enrollment.id,
        course_version_id: enrollment.versionId,
        attempt_number: Number(n) + 1,
        status,
        started_at: at,
        submitted_at: status === 'IN_PROGRESS' ? null : new Date(at.getTime() + 60_000),
        score: status === 'IN_PROGRESS' ? null : 80,
        passed: status === 'PASSED',
        randomization_seed: 'seed',
      })
      .execute();
    for (let i = 0; i < events; i++) await appendEvent(db, id, i === 0 ? 'attempt.started' : 'answer.saved', { i }, new Date(at.getTime() + i * 1000));
    if (lateEventAt) await appendEvent(db, id, 'answer.saved', { late: true }, lateEventAt);
    return id;
  };
  const eventsOf = async (attemptId: string) =>
    Number((await db.selectFrom('attempt_events').select(sql<number>`COUNT(*)`.as('n')).where('attempt_id', '=', attemptId).executeTakeFirstOrThrow()).n);

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng']) tokens[who] = (await login(app, who)).token;
    const e = await db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .select(['e.id', 'e.course_version_id'])
      .where('a.tenant_id', '=', tenantId)
      .limit(1)
      .executeTakeFirstOrThrow();
    enrollment = { id: e.id, versionId: e.course_version_id };
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await db.deleteFrom('purge_jobs').execute();
    await db.updateTable('users').set({ password_hash: null, password_temporary: 0, failed_sign_ins: 0, locked_until: null }).where('id', '=', users.admin!).execute();
  });

  it('is for Super Admins only', async () => {
    for (const who of ['lnd', 'auditor', 'manager.eng']) {
      await http().get('/api/v1/retention').set(as(who)).expect(403);
      await http().post('/api/v1/retention/preview').set(as(who)).send({ dataClass: 'audit_logs', window: '5y' }).expect(403);
      await http().post('/api/v1/retention/purge').set(as(who)).send(purgeBody('audit_logs', '5y')).expect(403);
    }
    const overview = await http().get('/api/v1/retention').set(as('admin')).expect(200);
    expect(overview.body).toEqual({ hasPassword: false, jobs: [] });
  });

  it('previews exact counts and dates for each class without deleting anything, and audits the preview', async () => {
    const auditOld = [1, 2, 3].map((i) => ({ tenant_id: tenantId, actor_id: users.ravi!, action: 'test.old', created_at: new Date(OLD.getTime() + i * 86400_000) }));
    await db.insertInto('audit_logs').values(auditOld).execute();
    const ev = (published: boolean) => ({ tenant_id: tenantId, aggregate_type: 'test', aggregate_id: newId(), event_type: 'test.old', payload: '{}', occurred_at: OLD, published_at: published ? OLD : null });
    await db.insertInto('domain_events').values([ev(true), ev(true), ev(false)]).execute();
    const mail = (status: 'SENT' | 'PENDING') => ({ id: newId(), tenant_id: tenantId, user_id: users.ravi!, template: 'TEST', dedupe_key: newId(), data: '{}', status, created_at: OLD });
    await db.insertInto('email_notifications').values([mail('SENT'), mail('SENT'), mail('PENDING')]).execute();
    await db.insertInto('flashcard_sessions').values([1, 2].map(() => ({ id: newId(), tenant_id: tenantId, enrollment_id: enrollment.id, card_count: 5, started_at: OLD }))).execute();
    const a = await addAttempt('PASSED', 3);
    const b = await addAttempt('FAILED', 2);
    const running = await addAttempt('IN_PROGRESS', 2);
    const late = await addAttempt('PASSED', 2, OLD, clock.now()); // has an event after the cutoff: kept whole

    const preview = async (dataClass: string) =>
      (await http().post('/api/v1/retention/preview').set(as('admin')).send({ dataClass, window: '5y' }).expect(200)).body as RetentionPreview;
    const events = await preview('attempt_events');
    expect(events).toMatchObject({ rows: 5, attempts: 2, people: 1, courses: 1, oldestAt: OLD.toISOString(), cutoffDate: retentionCutoff('5y', today()) });
    expect(events.phrase).toBe(`PURGE ATTEMPT_EVENTS BEFORE ${events.cutoffDate}`);
    expect(events.approxBytes).toBeGreaterThan(0);
    expect(await preview('audit_logs')).toMatchObject({ rows: 3, people: 1, courses: null, newestAt: new Date(OLD.getTime() + 3 * 86400_000).toISOString() });
    expect((await preview('domain_events')).rows).toBe(2);
    expect((await preview('email_notifications')).rows).toBe(2);
    expect(await preview('flashcard_sessions')).toMatchObject({ rows: 2, people: 1, courses: 1 });
    expect((await preview('guided_checkpoint_tries')).rows).toBe(0);
    expect((await preview('webhook_deliveries')).rows).toBe(0);

    for (const id of [a, b, running, late]) expect(await eventsOf(id)).toBeGreaterThan(0);
    const logged = await audits('retention.preview');
    expect(logged).toHaveLength(7);
    expect(logged.at(-1)).toMatchObject({ actor_id: users.admin, resource_id: 'attempt_events' });
    expect(logged.at(-1)!.details).toMatchObject({ rows: 5, window: '5y' });

    // The audit log never offers less than a year.
    const floor = await http().post('/api/v1/retention/preview').set(as('admin')).send({ dataClass: 'audit_logs', window: '6m' }).expect(422);
    expect(floor.body.error.code).toBe('AUDIT_LOG_FLOOR');
    // Unknown classes (people, courses, files) are refused.
    await http().post('/api/v1/retention/preview').set(as('admin')).send({ dataClass: 'users', window: '5y' }).expect(400);
  });

  it('refuses a wrong phrase, a missing tick, no password and a wrong password (which counts toward the lockout)', async () => {
    const noPassword = await http().post('/api/v1/retention/purge').set(as('admin')).send(purgeBody('domain_events', '5y')).expect(422);
    expect(noPassword.body.error.code).toBe('NO_PASSWORD');

    await db.updateTable('users').set({ password_hash: await hashPassword(PASSWORD) }).where('id', '=', users.admin!).execute();
    expect((await http().get('/api/v1/retention').set(as('admin')).expect(200)).body.hasPassword).toBe(true);

    const phrase = await http()
      .post('/api/v1/retention/purge')
      .set(as('admin'))
      .send(purgeBody('domain_events', '5y', { phrase: 'PURGE DOMAIN_EVENTS' }))
      .expect(422);
    expect(phrase.body.error.code).toBe('WRONG_PHRASE');
    await http().post('/api/v1/retention/purge').set(as('admin')).send(purgeBody('domain_events', '5y', { acknowledged: false })).expect(400);
    const stale = await http().post('/api/v1/retention/purge').set(as('admin')).send(purgeBody('domain_events', '5y', { cutoffDate: '2020-01-01' })).expect(409);
    expect(stale.body.error.code).toBe('PREVIEW_STALE');

    const wrong = await http().post('/api/v1/retention/purge').set(as('admin')).send(purgeBody('domain_events', '5y', { password: 'not my password' })).expect(422);
    expect(wrong.body.error.code).toBe('WRONG_PASSWORD');
    const admin = await db.selectFrom('users').select('failed_sign_ins').where('id', '=', users.admin!).executeTakeFirstOrThrow();
    expect(admin.failed_sign_ins).toBe(1);
    expect((await audits('auth.sign_in_failed'))[0]).toMatchObject({ resource_id: users.admin });
    expect(await db.selectFrom('purge_jobs').selectAll().execute()).toHaveLength(0);
    // The password never reaches the audit log.
    const all = await db.selectFrom('audit_logs').select('details').execute();
    expect(JSON.stringify(all)).not.toContain('not my password');
    expect(JSON.stringify(all)).not.toContain(PASSWORD);
  });

  it('keeps whole attempt chains together in a batch', async () => {
    const big = await addAttempt('PASSED', 7, new Date('2014-01-01T00:00:00Z'));
    const cutoff = new Date(`${retentionCutoff('5y', today())}T00:00:00Z`);
    const spec = DATA_CLASSES.attempt_events;
    await db.transaction().execute(async (tx) => {
      // Limit 4: the first attempt (by id) is taken whole even past the limit, or alone with nothing else that would overflow.
      const batch = (await spec.takeBatch(tx, tenantId, cutoff, 4))!;
      const byAttempt = new Map<string, number>();
      for (const r of batch.rows) byAttempt.set(r.attempt_id as string, (byAttempt.get(r.attempt_id as string) ?? 0) + 1);
      for (const [attemptId, n] of byAttempt) expect(n).toBe(await eventsOf(attemptId));
      if (byAttempt.size > 1) expect(batch.rows.length).toBeLessThanOrEqual(4);
      throw new Error('rollback');
    }).catch((err: Error) => expect(err.message).toBe('rollback'));
    expect(await eventsOf(big)).toBe(7);
  });

  it('purges attempt history in the worker with an archive, manifest, receipt and audit entries', async () => {
    await db.updateTable('users').set({ password_hash: await hashPassword(PASSWORD) }).where('id', '=', users.admin!).execute();
    const inScope = await db
      .selectFrom('attempts')
      .select('id')
      .where('enrollment_id', '=', enrollment.id)
      .where('status', 'in', ['PASSED', 'FAILED'])
      .where('started_at', '<', new Date('2016-01-01'))
      .execute();
    const keep = await db.selectFrom('attempts').select('id').where('enrollment_id', '=', enrollment.id).where('status', '=', 'IN_PROGRESS').execute();
    const preview = (await http().post('/api/v1/retention/preview').set(as('admin')).send({ dataClass: 'attempt_events', window: '5y' }).expect(200)).body as RetentionPreview;

    const started = await http().post('/api/v1/retention/purge').set(as('admin')).send(purgeBody('attempt_events', '5y')).expect(202);
    const job = started.body as PurgeJobItem;
    expect(job).toMatchObject({ status: 'QUEUED', expectedRows: preview.rows, archiveRequested: true, requestedBy: { id: users.admin } });
    expect((await audits('retention.purge_start'))[0]).toMatchObject({ actor_id: users.admin, resource_id: job.id });

    // One purge at a time per company, in the service and in the database.
    const second = await http().post('/api/v1/retention/purge').set(as('admin')).send(purgeBody('domain_events', '5y')).expect(409);
    expect(second.body.error.code).toBe('PURGE_RUNNING');
    await expect(
      db
        .insertInto('purge_jobs')
        .values({ id: newId(), tenant_id: tenantId, requested_by: users.admin!, data_class: 'domain_events', cutoff_date: '2020-01-01', dry_run_counts: '{}', confirmation_phrase: 'x', expected_row_count: 0, approx_bytes: 0, status: 'QUEUED' })
        .execute(),
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });

    const result = (await run(4))!;
    expect(result).toMatchObject({ jobId: job.id, status: 'COMPLETED', deletedRows: preview.rows, error: null });
    for (const a of inScope) {
      // The chains of the "late" attempt stay whole; all others are gone entirely.
      const n = await eventsOf(a.id);
      if (n > 0) expect(await verifyChain(db, a.id)).toBeNull();
    }
    for (const a of keep) expect(await eventsOf(a.id)).toBeGreaterThan(0);
    const scores = await db.selectFrom('attempts').select(['id', 'score']).where('id', 'in', inScope.map((a) => a.id)).execute();
    expect(scores).toHaveLength(inScope.length); // attempts and scores stay
    expect(scores.every((s) => Number(s.score) === 80)).toBe(true);

    // The archive: every deleted row, gzip JSON lines, with a manifest that carries the file's SHA-256.
    const done = await db.selectFrom('purge_jobs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
    expect(done.status).toBe('COMPLETED');
    const path = archivePath(TEST_FILE_DIR, done.archive_storage_key!);
    expect(done.archive_storage_key).toMatch(new RegExp(`^retention-archives/${tenantId}/`));
    const bytes = await readFile(path);
    const sha = createHash('sha256').update(bytes).digest('hex');
    expect(done.archive_sha256).toBe(sha);
    const lines = gunzipSync(bytes).toString('utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(preview.rows);
    expect(lines[0]).toHaveProperty('event_hash');
    const manifest = JSON.parse(await readFile(path.replace(/\.jsonl\.gz$/, '.manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ jobId: job.id, rows: preview.rows, sha256: sha, bytes: bytes.length, complete: true, table: 'attempt_events' });
    // Not an asset: nothing in the library or the quota.
    expect(await db.selectFrom('content_assets').select('id').where('storage_key', 'like', 'retention-archives/%').execute()).toHaveLength(0);

    const finish = (await audits('retention.purge_finish'))[0]!;
    expect(finish).toMatchObject({ actor_id: null, resource_id: job.id });
    expect(finish.details).toMatchObject({ status: 'COMPLETED', deletedRows: preview.rows, archive: { sha256: sha } });
    const mail = await finishedMail(job.id);
    expect(mail).toMatchObject({ user_id: users.admin, template: 'PURGE_FINISHED', status: 'PENDING', data: { completed: true, deletedRows: preview.rows } });
    expect((mail.data as { archiveFileName: string }).archiveFileName).toMatch(/\.jsonl\.gz$/);

    const receipt = await http().get(`/api/v1/retention/jobs/${job.id}/receipt`).set(as('admin')).expect(200);
    expect(receipt.headers['content-disposition']).toContain('attachment');
    const r = JSON.parse(receipt.text) as PurgeReceipt;
    expect(r).toMatchObject({ jobId: job.id, dataClass: 'attempt_events', status: 'COMPLETED', counts: { previewed: preview.rows, deleted: preview.rows }, archive: { sha256: sha } });
    expect(r.requestedBy?.id).toBe(users.admin);

    await http().get(`/api/v1/retention/jobs/${job.id}/archive`).set(as('lnd')).expect(403);
    const dl = await http()
      .get(`/api/v1/retention/jobs/${job.id}/archive`)
      .set(as('admin'))
      .buffer(true)
      .parse((res, cb) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => cb(null, Buffer.concat(parts)));
      })
      .expect(200);
    expect(createHash('sha256').update(dl.body as Buffer).digest('hex')).toBe(sha);
    expect((await audits('retention.archive_download'))[0]).toMatchObject({ actor_id: users.admin, resource_id: job.id });

    const list = (await http().get('/api/v1/retention').set(as('admin')).expect(200)).body;
    expect(list.jobs[0]).toMatchObject({ id: job.id, status: 'COMPLETED', deletedRows: preview.rows, archiveSha256: sha });
    // Nothing left in scope.
    expect((await http().post('/api/v1/retention/preview').set(as('admin')).send({ dataClass: 'attempt_events', window: '5y' }).expect(200)).body.rows).toBe(0);
  });

  it('keeps the history of attempts still waiting for a review decision or a grade, and reports them (TD-48)', async () => {
    await db.updateTable('users').set({ password_hash: await hashPassword(PASSWORD) }).where('id', '=', users.admin!).execute();
    const flagged = async (status: 'VOIDED' | 'FAILED' | 'GRADING', verdict: 'REVIEW' | 'INVALID' | null, decision?: 'NOTE' | 'VOID') => {
      const id = await addAttempt('FAILED', 3);
      await db.updateTable('attempts').set({ status, integrity_verdict: verdict }).where('id', '=', id).execute();
      if (decision) {
        await db
          .insertInto('review_decisions')
          .values({ id: newId(), tenant_id: tenantId, attempt_id: id, action: decision, decided_by: users.admin!, decided_as: 'LND', note: 'Checked the timeline.', status_before: status, status_after: status, previous_decision_id: null, created_at: OLD })
          .execute();
      }
      return id;
    };
    const voidedUndecided = await flagged('VOIDED', 'INVALID');
    const reviewNoteOnly = await flagged('FAILED', 'REVIEW', 'NOTE');
    const grading = await flagged('GRADING', null);
    const decided = await flagged('VOIDED', 'INVALID', 'VOID');

    const preview = (await http().post('/api/v1/retention/preview').set(as('admin')).send({ dataClass: 'attempt_events', window: '5y' }).expect(200)).body as RetentionPreview;
    expect(preview.rows).toBe(3); // only the decided attempt
    const job = (await http().post('/api/v1/retention/purge').set(as('admin')).send(purgeBody('attempt_events', '5y')).expect(202)).body as PurgeJobItem;
    const result = (await run())!;
    expect(result).toMatchObject({ jobId: job.id, status: 'COMPLETED', deletedRows: 3, skippedAttempts: 3 });
    for (const id of [voidedUndecided, reviewNoteOnly, grading]) {
      expect(await eventsOf(id)).toBe(3);
      expect(await verifyChain(db, id)).toBeNull();
    }
    expect(await eventsOf(decided)).toBe(0);
    expect((await audits('retention.purge_finish'))[0]!.details).toMatchObject({ status: 'COMPLETED', deletedRows: 3, skippedAttempts: 3 });

  });

  it('never deletes the last year of the audit log, nor the record of the purge', async () => {
    await db.updateTable('users').set({ password_hash: await hashPassword(PASSWORD) }).where('id', '=', users.admin!).execute();
    const at = (months: number) => new Date(`${monthsBefore(today(), months)}T12:00:00Z`);
    await db
      .insertInto('audit_logs')
      .values([
        { tenant_id: tenantId, action: 'test.floor.old', created_at: at(14) },
        { tenant_id: tenantId, action: 'test.floor.recent', created_at: at(6) },
      ])
      .execute();
    await http().post('/api/v1/retention/purge').set(as('admin')).send(purgeBody('audit_logs', '1y', { archive: false })).expect(202);
    // A job whose cutoff is today (only possible by editing the database) still keeps the last year.
    await run();
    await db
      .insertInto('purge_jobs')
      .values({ id: newId(), tenant_id: tenantId, requested_by: users.admin!, data_class: 'audit_logs', cutoff_date: today(), dry_run_counts: '{}', archive_requested: false, confirmation_phrase: 'x', expected_row_count: 0, approx_bytes: 0, status: 'QUEUED' })
      .execute();
    expect((await run())!.status).toBe('COMPLETED');
    expect(await audits('test.floor.old')).toHaveLength(0);
    expect(await audits('test.floor.recent')).toHaveLength(1);
    expect((await audits('retention.purge_start')).length).toBeGreaterThan(0);
    expect((await audits('retention.preview')).length).toBeGreaterThan(0);
    const job = await db.selectFrom('purge_jobs').selectAll().where('data_class', '=', 'audit_logs').orderBy('created_at').executeTakeFirstOrThrow();
    expect(job.archive_file_name).toBeNull(); // archive turned off
  });

  it('marks a purge whose worker stopped as failed, so a new one can start', async () => {
    await db
      .insertInto('purge_jobs')
      .values({ id: newId(), tenant_id: tenantId, requested_by: users.admin!, data_class: 'domain_events', cutoff_date: '2020-01-01', dry_run_counts: '{}', confirmation_phrase: 'x', expected_row_count: 0, approx_bytes: 0, status: 'RUNNING', started_at: new Date(clock.ms() - 3600_000) })
      .execute();
    expect(await failStalePurges(db)).toBe(1);
    const job = await db.selectFrom('purge_jobs').selectAll().executeTakeFirstOrThrow();
    expect(job.status).toBe('FAILED');
    expect(job.error_message).toContain('worker stopped');
    expect((await finishedMail(job.id)).data).toMatchObject({ completed: false, deletedRows: 0, archiveFileName: null });
  });

  it('stops a running purge cleanly once it was marked failed elsewhere, and never turns it into completed (finding 7)', async () => {
    const events = Array.from({ length: 6 }, (_, i) => ({ tenant_id: tenantId, aggregate_type: 'test', aggregate_id: `stalled-${i}`, event_type: 'test.stalled', actor_id: null, payload: '{}', occurred_at: OLD, published_at: OLD }));
    await db.insertInto('domain_events').values(events).execute();
    const remaining = async () =>
      Number(
        (
          await db
            .selectFrom('domain_events')
            .select(sql<number>`COUNT(*)`.as('n'))
            .where('tenant_id', '=', tenantId)
            .where('occurred_at', '<', new Date('2016-01-01T00:00:00Z'))
            .where('published_at', 'is not', null)
            .executeTakeFirstOrThrow()
        ).n,
      );
    const inScope = await remaining();
    const jobId = newId();
    await db
      .insertInto('purge_jobs')
      .values({ id: jobId, tenant_id: tenantId, requested_by: users.admin!, data_class: 'domain_events', cutoff_date: '2016-01-01', dry_run_counts: '{}', confirmation_phrase: 'x', expected_row_count: 6, approx_bytes: 0, status: 'QUEUED', created_at: clock.now() })
      .execute();
    const running = runNextPurge(db, { filesRoot: TEST_FILE_DIR, batchRows: 1, pauseMs: 400 });
    // Another worker takes the job as stalled after the first batch.
    for (let i = 0; i < 100; i++) {
      const j = await db.selectFrom('purge_jobs').select('deleted_row_count').where('id', '=', jobId).executeTakeFirstOrThrow();
      if (Number(j.deleted_row_count) > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    // A fresh heartbeat: the stale check leaves it alone.
    expect(await failStalePurges(db)).toBe(0);
    await db.updateTable('purge_jobs').set({ status: 'FAILED', completed_at: clock.now(), error_message: 'Marked failed by another worker.' }).where('id', '=', jobId).execute();

    const result = await running;
    expect(result).toMatchObject({ jobId, status: 'FAILED' });
    expect(result!.error).toMatch(/marked as failed while it ran/);
    const job = await db.selectFrom('purge_jobs').selectAll().where('id', '=', jobId).executeTakeFirstOrThrow();
    expect(job).toMatchObject({ status: 'FAILED', error_message: 'Marked failed by another worker.' });
    // Nothing deleted after it was marked failed: the count on the job matches what is gone.
    expect(Number(job.deleted_row_count)).toBe(result!.deletedRows);
    expect(inScope - (await remaining())).toBe(result!.deletedRows);
    expect(await remaining()).toBeGreaterThan(0);
    expect((await audits('retention.purge_finish')).filter((a) => a.resource_id === jobId)).toHaveLength(0);
    await db.deleteFrom('domain_events').where('event_type', '=', 'test.stalled').execute();
  });

  it('lists deleted courses and bundles and restores them, refusing a course whose draft uses purged files', async () => {
    const course = await publishCourse(app, tokens.admin!, { title: 'Restore drill', files: [{ body: pdfFile(), name: 'drill.pdf' }] });
    await http().delete(`/api/v1/courses/${course.courseId}`).set(as('lnd')).expect(204);
    const deleted = (await http().get('/api/v1/courses/deleted').set(as('lnd')).expect(200)).body;
    expect(deleted[0]).toMatchObject({ id: course.courseId, title: 'Restore drill', publishedVersions: 1, purgedFiles: [] });
    await http().get('/api/v1/courses/deleted').set(as('manager.eng')).expect(403);

    await db.updateTable('content_assets').set({ purged_at: clock.now() }).where('id', '=', course.assetIds[0]!).execute();
    expect((await http().get('/api/v1/courses/deleted').set(as('lnd')).expect(200)).body[0].purgedFiles).toEqual(['drill.pdf']);
    const refused = await http().post(`/api/v1/courses/${course.courseId}/restore`).set(as('lnd')).expect(409);
    expect(refused.body.error).toMatchObject({ code: 'FILES_PURGED' });
    expect(refused.body.error.message).toContain('drill.pdf');

    await db.updateTable('content_assets').set({ purged_at: null }).where('id', '=', course.assetIds[0]!).execute();
    const restored = await http().post(`/api/v1/courses/${course.courseId}/restore`).set(as('lnd')).expect(200);
    expect(restored.body.title).toBe('Restore drill');
    await http().get(`/api/v1/courses/${course.courseId}`).set(as('lnd')).expect(200);
    await http().post(`/api/v1/courses/${course.courseId}/restore`).set(as('lnd')).expect(409);
    expect((await audits('course.restore'))[0]).toMatchObject({ actor_id: users.lnd, resource_id: course.courseId });

    const bundleId = newId();
    await db.insertInto('bundles').values({ id: bundleId, tenant_id: tenantId, title: 'Old starter pack', created_by: users.lnd!, deleted_at: clock.now() }).execute();
    await db.insertInto('bundle_items').values({ id: newId(), bundle_id: bundleId, course_id: course.courseId, sequence_order: 1 }).execute();
    const bundles = (await http().get('/api/v1/bundles/deleted').set(as('lnd')).expect(200)).body;
    expect(bundles).toEqual([expect.objectContaining({ id: bundleId, title: 'Old starter pack', courseCount: 1 })]);
    await http().post(`/api/v1/bundles/${bundleId}/restore`).set(as('manager.eng')).expect(403);
    await http().post(`/api/v1/bundles/${bundleId}/restore`).set(as('lnd')).expect(200);
    expect((await http().get('/api/v1/bundles').set(as('lnd')).expect(200)).body.some((b: { id: string }) => b.id === bundleId)).toBe(true);
    expect((await audits('bundle.restore'))[0]).toMatchObject({ resource_id: bundleId });
  });
});
