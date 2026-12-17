import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AttemptHistory, LearnerAttempt, LearnerEnrollment } from '@skillforge/shared';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { pdf } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR } from './helpers';
import { enroll, mcq, publishCourse, type PublishedCourse } from './learning-fixtures';

describe('attempt history and attempt limits', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let quiz: PublishedCourse;
  let ravi: string;

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'ravi', 'manager.eng', 'manager.sales', 'auditor']) tokens[who] = (await login(app, who)).token;
    quiz = await publishCourse(app, tokens.lnd!, {
      title: 'Single Try Quiz',
      files: [{ body: pdf(1), name: 'Notes.pdf', requiredPct: 0 }],
      questions: [mcq('L1')],
      test: { shuffle: false, revealRule: 'NEVER', hintsAllowed: false },
      maxAttempts: 1,
    });
    ravi = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.lnd!, courseId: quiz.courseId });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const setLimit = (who: string, id: string, allowedAttempts: number | null, reason = 'Retake agreed in the team review') =>
    http().put(`/api/v1/enrollments/${id}/attempt-limit`).set(as(who)).send({ allowedAttempts, reason });
  const history = (who: string, id: string) => http().get(`/api/v1/enrollments/${id}/attempts`).set(as(who));
  const failOnce = async () => {
    const a = (await http().post(`/api/v1/my/enrollments/${ravi}/attempts`).set(as('ravi')).expect(201)).body as LearnerAttempt;
    await http().put(`/api/v1/my/attempts/${a.id}/answers/${a.questions[0]!.key}`).set(as('ravi')).send({ optionIds: ['b'] }).expect(200);
    await http().post(`/api/v1/my/attempts/${a.id}/submit`).set(as('ravi')).expect(200);
  };
  const status = async () => (await db.selectFrom('enrollments').select(['status', 'allowed_attempts']).where('id', '=', ravi).executeTakeFirstOrThrow());

  it('fails the enrollment when the only attempt fails', async () => {
    await failOnce();
    expect(await status()).toEqual({ status: 'FAILED', allowed_attempts: 1 });
  });

  it('shows the history only to people who can see the employee', async () => {
    const h = (await history('manager.eng', ravi).expect(200)).body as AttemptHistory;
    expect(h).toMatchObject({ employee: { fullName: 'RAVI KUMAR SHAH' }, course: { title: 'Single Try Quiz' }, status: 'FAILED', attemptsUsed: 1, allowedAttempts: 1 });
    expect(h.entries.map((e) => [e.kind, e.attempt?.status])).toEqual([['ATTEMPT', 'FAILED']]);
    await history('auditor', ravi).expect(200);
    await history('manager.sales', ravi).expect(404);
    await history('ravi', ravi).expect(403);
  });

  it('lets only managers in scope and admins change the limit, with a reason', async () => {
    await setLimit('manager.sales', ravi, 2).expect(404);
    await setLimit('auditor', ravi, 2).expect(403);
    await setLimit('ravi', ravi, 2).expect(403);
    await setLimit('manager.eng', ravi, 0).expect(400);
    await setLimit('manager.eng', ravi, 2, 'no').expect(400);
    expect(await status()).toEqual({ status: 'FAILED', allowed_attempts: 1 });
  });

  it('returns a Failed enrollment to In progress when the limit is raised, and logs the change', async () => {
    const h = (await setLimit('manager.eng', ravi, 2).expect(200)).body as AttemptHistory;
    expect(h).toMatchObject({ status: 'IN_PROGRESS', attemptsUsed: 1, allowedAttempts: 2 });
    expect(h.entries[1]).toMatchObject({
      kind: 'LIMIT_CHANGE',
      limitChange: { oldLimit: 1, newLimit: 2, attemptsUsed: 1, reason: 'Retake agreed in the team review', changedBy: 'MARCUS REID' },
    });
    const audit = await db.selectFrom('audit_logs').select(['actor_id', 'details']).where('action', '=', 'enrollment.attempt_limit.set').executeTakeFirstOrThrow();
    expect(audit.actor_id).toBe(users['mgrEng']);
    expect(audit.details).toMatchObject({ oldLimit: 1, newLimit: 2, attemptsUsed: 1, statusBefore: 'FAILED', statusAfter: 'IN_PROGRESS', employeeName: 'RAVI KUMAR SHAH' });

    const view = (await http().get(`/api/v1/my/enrollments/${ravi}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
    expect(view.test).toMatchObject({ attemptsUsed: 1, allowedAttempts: 2, lockedReason: null });
    expect((await setLimit('manager.eng', ravi, 2).expect(409)).body.error.code).toBe('LIMIT_UNCHANGED');
  });

  it('refuses a limit below the attempts used and allows unlimited', async () => {
    await failOnce();
    expect(await status()).toEqual({ status: 'FAILED', allowed_attempts: 2 });
    const below = await setLimit('lnd', ravi, 1).expect(422);
    expect(below.body.error).toMatchObject({ code: 'ATTEMPT_LIMIT_BELOW_USED', message: 'The limit cannot be below the 2 attempts already used.' });
    const h = (await setLimit('lnd', ravi, null, 'Unlimited practice before the audit').expect(200)).body as AttemptHistory;
    expect(h).toMatchObject({ status: 'IN_PROGRESS', allowedAttempts: null, attemptsUsed: 2 });
    expect(h.entries.map((e) => e.kind)).toEqual(['ATTEMPT', 'LIMIT_CHANGE', 'ATTEMPT', 'LIMIT_CHANGE']);
  });

  it('marks the enrollment Failed when the limit is lowered to the attempts used', async () => {
    const h = (await setLimit('lnd', ravi, 2, 'Back to the standard limit').expect(200)).body as AttemptHistory;
    expect(h.status).toBe('FAILED');
  });

  it('does not let managers change their own limit', async () => {
    const own = await enroll(db, { tenantId, userId: users['mgrEng']!, byUserId: users.lnd!, courseId: quiz.courseId });
    const res = await setLimit('manager.eng', own, 3).expect(403);
    expect(res.body.error.message).toBe('You cannot change your own attempt limit.');
  });
});
