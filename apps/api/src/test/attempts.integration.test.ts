import type { NestExpressApplication } from '@nestjs/platform-express';
import type { LearnerAttempt, LearnerEnrollment } from '@skillforge/shared';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { verifyChain } from '../modules/learning/attempt-events';
import { CertificateIssuer } from '../modules/certificates/certificate-issuer';
import { autoSubmitter } from '../modules/learning/attempt.service';
import { pdf } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR, testConfig } from './helpers';
import { enroll, mcq, publishCourse, type PublishedCourse } from './learning-fixtures';
import { clock } from '../common/clock';

/** Anything that would give an answer away before the reveal rule allows it. */
const ANSWER_LEAK = /isCorrect|correctOptionIds|explanation|Because of/;

describe('test attempts', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let quiz: PublishedCourse;
  let practice: PublishedCourse;
  const leaks: string[] = [];

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'ravi', 'priya', 'tomas', 'kiran']) tokens[who] = (await login(app, who)).token;
    quiz = await publishCourse(app, tokens.lnd!, {
      title: 'Password Quiz',
      files: [{ body: pdf(1), name: 'Passwords.pdf', requiredPct: 100 }],
      questions: [mcq('Q1', 'a', 2), mcq('Q2', 'b'), mcq('Q3', 'c')],
      test: { shuffle: true, revealRule: 'AFTER_PASS_OR_LAST', hintsAllowed: false },
      passingScore: 70,
      maxAttempts: 2,
      timeLimitMinutes: 10,
    });
    practice = await publishCourse(app, tokens.lnd!, {
      title: 'Phishing Practice',
      moduleType: 'PRACTICE_TEST',
      questions: [mcq('P1'), mcq('P2')],
      test: { shuffle: false, revealRule: 'AFTER_EACH_ATTEMPT', hintsAllowed: true },
      passingScore: null,
      maxAttempts: null,
    });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  /** Records learner responses given before the answers may be shown, for the leak check at the end. */
  const keep = <T extends { body: unknown }>(res: T) => {
    leaks.push(JSON.stringify(res.body));
    return res;
  };
  const start = (who: string, enrollmentId: string) => http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as(who));
  const save = (who: string, attemptId: string, key: string, optionIds: string[]) =>
    http().put(`/api/v1/my/attempts/${attemptId}/answers/${key}`).set(as(who)).send({ optionIds });
  const submit = (who: string, attemptId: string) => http().post(`/api/v1/my/attempts/${attemptId}/submit`).set(as(who));
  const correct = (key: string) => {
    const i = quiz.questions.findIndex((q) => q.id === key);
    return i === -1 ? 'a' : ['a', 'b', 'c'][i]!;
  };
  const wrong = (key: string) => (correct(key) === 'a' ? 'b' : 'a');
  const finishContent = async (who: string, enrollmentId: string) => {
    const body = { kind: 'PDF', assetId: quiz.assetIds[0], page: 1 };
    await http().post(`/api/v1/my/enrollments/${enrollmentId}/progress`).set(as(who)).send(body).expect(200);
    await db.updateTable('asset_progress').set({ last_report_at: new Date(clock.ms() - 10_000) }).where('enrollment_id', '=', enrollmentId).execute();
    await http().post(`/api/v1/my/enrollments/${enrollmentId}/progress`).set(as(who)).send(body).expect(200);
  };
  const answerAll = async (who: string, a: LearnerAttempt, pick: (key: string) => string) => {
    for (const q of a.questions) keep(await save(who, a.id, q.key, [pick(q.key)]).expect(200));
  };

  let ravi: string;
  let first: LearnerAttempt;

  it('keeps the test locked until the main content is done', async () => {
    ravi = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.lnd!, courseId: quiz.courseId });
    const res = await start('ravi', ravi).expect(422);
    expect(res.body.error).toMatchObject({ code: 'CONTENT_NOT_DONE', message: 'Finish the main content first: Passwords.pdf (0% of 100%).' });
  });

  it('starts one attempt with its own order and deadline, and returns it again to a second tab', async () => {
    await finishContent('ravi', ravi);
    const [a, b] = await Promise.all([start('ravi', ravi).expect(201), start('ravi', ravi).expect(201)]);
    keep(a);
    first = a.body as LearnerAttempt;
    expect((b.body as LearnerAttempt).id).toBe(first.id);
    expect(first).toMatchObject({ attemptNumber: 1, status: 'IN_PROGRESS', attemptsUsed: 1, allowedAttempts: 2, result: null, review: null, answers: {} });
    expect(first.questions.map((q) => q.key).sort()).toEqual(quiz.questions.map((q) => q.id).sort());
    expect(first.questions[0]!.options.map((o) => Object.keys(o).sort())).toEqual([['id', 'text'], ['id', 'text'], ['id', 'text']]);
    expect(first.questions.some((q) => 'hint' in q)).toBe(false);
    const minutes = (Date.parse(first.deadlineAt!) - Date.parse(first.startedAt)) / 60000;
    expect(minutes).toBeCloseTo(10, 1);
    expect(await db.selectFrom('attempts').select('id').where('enrollment_id', '=', ravi).execute()).toHaveLength(1);
    const view = keep(await http().get(`/api/v1/my/enrollments/${ravi}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
    expect(view.test).toMatchObject({ openAttemptId: first.id, attemptsUsed: 1, lockedReason: null });
    expect(view.status).toBe('IN_PROGRESS');
  });

  it('checks every saved answer and hides the attempt from others', async () => {
    const key = first.questions[0]!.key;
    expect((await save('ravi', first.id, key, ['z']).expect(422)).body.error.code).toBe('INVALID_OPTION');
    expect((await save('ravi', first.id, key, ['a', 'b']).expect(422)).body.error.message).toBe('Choose one option.');
    await save('ravi', first.id, '0190a000-0000-7000-8000-000000000000', ['a']).expect(404);
    await save('priya', first.id, key, ['a']).expect(404);
    await http().get(`/api/v1/my/attempts/${first.id}`).set(as('priya')).expect(404);
    await submit('priya', first.id).expect(404);
    keep(await save('ravi', first.id, key, ['a']).expect(200));
    keep(await save('ravi', first.id, key, []).expect(200));
    const again = keep(await http().get(`/api/v1/my/attempts/${first.id}`).set(as('ravi')).expect(200)).body as LearnerAttempt;
    expect(again.answers).toEqual({});
    expect(again.questions.map((q) => q.key)).toEqual(first.questions.map((q) => q.key));
    expect(again.questions.map((q) => q.options.map((o) => o.id))).toEqual(first.questions.map((q) => q.options.map((o) => o.id)));
  });

  it('fails a wrong attempt without showing answers while attempts are left', async () => {
    await answerAll('ravi', first, wrong);
    const res = keep(await submit('ravi', first.id).expect(200)).body as LearnerAttempt;
    expect(res).toMatchObject({ status: 'FAILED', passed: false, score: 0, result: { pointsEarned: 0, pointsPossible: 4 }, review: null, attemptsUsed: 1 });
    expect((await save('ravi', first.id, first.questions[0]!.key, ['a']).expect(409)).body.error.code).toBe('ATTEMPT_CLOSED');
    await submit('ravi', first.id).expect(409);
    const e = await db.selectFrom('enrollments').select('status').where('id', '=', ravi).executeTakeFirstOrThrow();
    expect(e.status).toBe('IN_PROGRESS');
  });

  it('passes on the second attempt, shows the answers, completes the course and logs the attempt counts', async () => {
    const second = keep(await start('ravi', ravi).expect(201)).body as LearnerAttempt;
    expect(second.attemptNumber).toBe(2);
    await answerAll('ravi', second, correct);
    const res = (await submit('ravi', second.id).expect(200)).body as LearnerAttempt;
    expect(res).toMatchObject({ status: 'PASSED', passed: true, score: 100, attemptsUsed: 2, allowedAttempts: 2 });
    expect(res.review).toHaveLength(3);
    const q1 = quiz.questions[0]!;
    expect(res.review!.find((r) => r.key === q1.id)).toEqual({ key: q1.id, correctOptionIds: ['a'], explanation: 'Because of Q1', earned: 2 });
    const e = await db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .select(['e.status', 'e.progress_pct', 'a.status as assignment'])
      .where('e.id', '=', ravi)
      .executeTakeFirstOrThrow();
    expect(e).toMatchObject({ status: 'PASSED', progress_pct: 100, assignment: 'COMPLETED' });
    expect((await start('ravi', ravi).expect(422)).body.error.code).toBe('ALREADY_PASSED');

    const audits = await db.selectFrom('audit_logs').select(['action', 'details']).where('action', 'in', ['attempt.start', 'attempt.submit']).orderBy('id').execute();
    expect(audits.map((a) => a.action)).toEqual(['attempt.start', 'attempt.submit', 'attempt.start', 'attempt.submit']);
    expect(audits[3]!.details).toMatchObject({ attemptNumber: 2, attemptsUsed: 2, allowedAttempts: 2, score: 100, passed: true, enrollmentStatus: 'PASSED' });
  });

  it('keeps a tamper-evident history of each attempt', async () => {
    expect(await verifyChain(db, first.id)).toBeNull();
    const events = await db.selectFrom('attempt_events').select(['sequence_no', 'event_type']).where('attempt_id', '=', first.id).orderBy('sequence_no').execute();
    expect(events.map((e) => e.event_type)).toEqual(['attempt.started', 'answer.saved', 'answer.saved', 'answer.saved', 'answer.saved', 'answer.saved', 'attempt.submitted']);
    await db
      .updateTable('attempt_events')
      .set({ payload: JSON.stringify({ questionKey: 'x', optionIds: ['a'] }) })
      .where('attempt_id', '=', first.id)
      .where('sequence_no', '=', 3)
      .execute();
    expect(await verifyChain(db, first.id)).toBe(3);
  });

  it('marks the enrollment Failed when the last attempt fails', async () => {
    const id = await enroll(db, { tenantId, userId: users.priya!, byUserId: users.lnd!, courseId: quiz.courseId });
    await finishContent('priya', id);
    for (let i = 0; i < 2; i++) {
      const a = keep(await start('priya', id).expect(201)).body as LearnerAttempt;
      await answerAll('priya', a, wrong);
      const res = (await submit('priya', a.id).expect(200)).body as LearnerAttempt;
      // The last attempt reveals the answers under "after passing or the last attempt".
      expect(res.review === null).toBe(i === 0);
    }
    expect((await db.selectFrom('enrollments').select('status').where('id', '=', id).executeTakeFirstOrThrow()).status).toBe('FAILED');
    const res = await start('priya', id).expect(422);
    expect(res.body.error).toMatchObject({ code: 'NO_ATTEMPTS_LEFT', message: 'No attempts left. Your manager or an admin can allow more attempts.' });
  });

  it('refuses answers after the deadline and the worker submits the attempt', async () => {
    const id = await enroll(db, { tenantId, userId: users.tomas!, byUserId: users.lnd!, courseId: quiz.courseId });
    await finishContent('tomas', id);
    const a = keep(await start('tomas', id).expect(201)).body as LearnerAttempt;
    keep(await save('tomas', a.id, a.questions[0]!.key, [correct(a.questions[0]!.key)]).expect(200));
    await db.updateTable('attempts').set({ deadline_at: new Date(clock.ms() - 6_000) }).where('id', '=', a.id).execute();
    expect((await save('tomas', a.id, a.questions[1]!.key, ['a']).expect(409)).body.error.code).toBe('ATTEMPT_TIME_UP');

    expect(await autoSubmitter(db, CertificateIssuer.fromConfig(testConfig())).submitExpired()).toBe(1);
    expect(await autoSubmitter(db, CertificateIssuer.fromConfig(testConfig())).submitExpired()).toBe(0);
    const res = (await http().get(`/api/v1/my/attempts/${a.id}`).set(as('tomas')).expect(200)).body as LearnerAttempt;
    expect(res).toMatchObject({ status: 'FAILED', autoSubmitted: true });
    expect(await verifyChain(db, a.id)).toBeNull();
    const audit = await db.selectFrom('audit_logs').select(['actor_id', 'details']).where('action', '=', 'attempt.auto_submitted').where('resource_id', '=', a.id).executeTakeFirstOrThrow();
    expect(audit.actor_id).toBe(users.tomas);
  });

  it('gives practice tests hints, unlimited attempts and answers after each attempt', async () => {
    const id = await enroll(db, { tenantId, userId: users.kiran!, byUserId: users.lnd!, courseId: practice.courseId });
    const a = (await start('kiran', id).expect(201)).body as LearnerAttempt;
    expect(a.allowedAttempts).toBeNull();
    expect(a.questions.map((q) => [q.prompt, q.hint])).toEqual([
      ['P1', 'Hint for P1'],
      ['P2', 'Hint for P2'],
    ]);
    const res = (await submit('kiran', a.id).expect(200)).body as LearnerAttempt;
    // No pass mark: any finished attempt passes.
    expect(res).toMatchObject({ status: 'PASSED', score: 0 });
    expect(res.review).toHaveLength(2);
    const again = (await start('kiran', id).expect(201)).body as LearnerAttempt;
    expect(again.attemptNumber).toBe(2);
  });

  it('limits answer saves to 120 a minute per attempt', async () => {
    const id = await enroll(db, { tenantId, userId: users.kiran!, byUserId: users.lnd!, courseId: practice.courseId });
    const a = (await start('kiran', id).expect(201)).body as LearnerAttempt;
    const key = a.questions[0]!.key;
    // The limit counts per calendar minute: start early in a minute so the 121 saves stay in one.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 20_000) await new Promise((r) => setTimeout(r, left + 50));
    let limited = 0;
    for (let i = 0; i < 121; i++) {
      const res = await save('kiran', a.id, key, ['a']);
      if (res.status === 429) limited++;
    }
    expect(limited).toBe(1);
  }, 60_000);

  it('never sent an answer key, explanation or quiz hint before the reveal rule allowed it', () => {
    expect(leaks.length).toBeGreaterThan(20);
    for (const body of leaks) {
      expect(body).not.toMatch(ANSWER_LEAK);
      expect(body).not.toMatch(/Hint for Q/);
    }
  });
});
