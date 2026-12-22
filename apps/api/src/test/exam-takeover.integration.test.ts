import type { NestExpressApplication } from '@nestjs/platform-express';
import { EXAM_MOVED_MESSAGE, TAKEOVERS_PER_WINDOW, type ExamTakeoverResult, type LearnerAttempt, type ReviewDetail } from '@skillforge/shared';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock } from '../common/clock';
import type { DB } from '../db/database';
import { ExamLock } from '../modules/integrity/exam-lock';
import { pdf } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR, TEST_REDIS_URL } from './helpers';
import { enroll, mcq, publishCourse, type PublishedCourse } from './learning-fixtures';
import { TEST_NOW } from './setup-clock';

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** "Continue here" for a proctored exam open in another browser (ADR-029, TD-53). */
describe('exam takeover (ADR-029)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let exam: PublishedCourse;

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'manager.eng', 'ravi', 'priya', 'tomas', 'kiran', 'nina']) tokens[who] = (await login(app, who)).token;
    exam = await publishCourse(app, tokens.lnd!, {
      title: 'Takeover Exam',
      files: [{ body: pdf(1), name: 'Reading.pdf', role: 'SUPPLEMENTAL' }],
      questions: [mcq('T1', 'a'), mcq('T2', 'b'), mcq('T3', 'c')],
      test: { shuffle: false, revealRule: 'AFTER_PASS_OR_LAST', hintsAllowed: false },
      passingScore: 60,
      maxAttempts: 2,
      certificate: { enabled: false, validMonths: null },
      isProctored: true,
    });
  });
  afterAll(async () => {
    clock.pin(TEST_NOW);
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}`, 'user-agent': DESKTOP_UA });
  const advance = (seconds: number) => clock.pin(new Date(clock.ms() + seconds * 1000));
  const correct = (key: string) => ['a', 'b', 'c'][exam.questions.findIndex((q) => q.id === key)] ?? 'a';

  const start = (who: string, enrollmentId: string, sessionId: string) => http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as(who)).send({ sessionId });
  const save = (who: string, attemptId: string, key: string, optionId: string, sessionId: string) =>
    http().put(`/api/v1/my/attempts/${attemptId}/answers/${key}`).set(as(who)).set('x-exam-session', sessionId).send({ optionIds: [optionId] });
  const heartbeat = (who: string, attemptId: string, sessionId: string) => http().post(`/api/v1/my/attempts/${attemptId}/heartbeat`).set(as(who)).send({ sessionId, visible: true });
  const takeOver = (who: string, attemptId: string, sessionId: string) => http().post(`/api/v1/my/attempts/${attemptId}/take-over`).set(as(who)).send({ sessionId });
  const submit = (who: string, attemptId: string, sessionId: string) => http().post(`/api/v1/my/attempts/${attemptId}/submit`).set(as(who)).set('x-exam-session', sessionId);
  const eventsOf = (attemptId: string, type: string) =>
    db.selectFrom('attempt_events').select('payload').where('attempt_id', '=', attemptId).where('event_type', '=', type).orderBy('sequence_no').execute();
  const audits = (resourceId: string) => db.selectFrom('audit_logs').select(['details', 'actor_id']).where('action', '=', 'attempt.exam_takeover').where('resource_id', '=', resourceId).execute();

  async function open(who: string) {
    const enrollmentId = await enroll(db, { tenantId, userId: users[who]!, byUserId: users.lnd!, courseId: exam.courseId });
    const sessionId = randomUUID();
    const attempt = (await start(who, enrollmentId, sessionId).expect(201)).body as LearnerAttempt;
    return { enrollmentId, sessionId, attempt };
  }

  describe('moving the exam to another browser', () => {
    let ravi: Awaited<ReturnType<typeof open>>;
    const browserB = randomUUID();

    it('moves the lock at once: the new browser continues, the old one is told the exam moved', async () => {
      ravi = await open('ravi');
      const refused = await heartbeat('ravi', ravi.attempt.id, browserB).expect(409);
      expect(refused.body.error.code).toBe('DUPLICATE_SESSION');

      const res = (await takeOver('ravi', ravi.attempt.id, browserB).expect(200)).body as ExamTakeoverResult;
      expect(res).toMatchObject({ movedFromAnother: true, lockSeconds: 45 });
      await heartbeat('ravi', ravi.attempt.id, browserB).expect(200);

      const moved = await heartbeat('ravi', ravi.attempt.id, ravi.sessionId).expect(409);
      expect(moved.body.error).toMatchObject({ code: 'EXAM_MOVED', message: EXAM_MOVED_MESSAGE });
      const key = ravi.attempt.questions[0]!.key;
      expect((await save('ravi', ravi.attempt.id, key, correct(key), ravi.sessionId).expect(409)).body.error.code).toBe('EXAM_MOVED');
      expect((await submit('ravi', ravi.attempt.id, ravi.sessionId).expect(409)).body.error.code).toBe('EXAM_MOVED');
      expect((await start('ravi', ravi.enrollmentId, ravi.sessionId).expect(409)).body.error.code).toBe('EXAM_MOVED');
      // The moved browser is not a second tab: only the refused new browser was recorded as one.
      expect(await eventsOf(ravi.attempt.id, 'DUPLICATE_SESSION')).toHaveLength(1);
    });

    it('stays moved after the old lock would have lapsed, so an old window cannot take the exam back', async () => {
      advance(60);
      expect((await heartbeat('ravi', ravi.attempt.id, ravi.sessionId).expect(409)).body.error.code).toBe('EXAM_MOVED');
      expect((await takeOver('ravi', ravi.attempt.id, ravi.sessionId).expect(409)).body.error.code).toBe('EXAM_MOVED');
    });

    it('records the takeover in the attempt history and the audit log', async () => {
      const [event] = await eventsOf(ravi.attempt.id, 'EXAM_TAKEOVER');
      expect(event!.payload).toMatchObject({ sessionId: browserB, previousSessionId: ravi.sessionId, userAgent: DESKTOP_UA, source: 'server' });
      const [audit] = await audits(ravi.attempt.id);
      expect(audit!.actor_id).toBe(users.ravi);
      expect(audit!.details).toMatchObject({ sessionId: browserB, previousSessionId: ravi.sessionId, recorded: true });
    });

    it('records nothing more when this browser already has the exam', async () => {
      const res = (await takeOver('ravi', ravi.attempt.id, browserB).expect(200)).body as ExamTakeoverResult;
      expect(res.movedFromAnother).toBe(false);
      expect(await eventsOf(ravi.attempt.id, 'EXAM_TAKEOVER')).toHaveLength(1);
      expect(await audits(ravi.attempt.id)).toHaveLength(1);
    });

    it('scores the takeover as a small deduction in place of the second-tab event, so the pass stands', async () => {
      for (const q of ravi.attempt.questions) {
        advance(60);
        await save('ravi', ravi.attempt.id, q.key, correct(q.key), browserB).expect(200);
      }
      const done = (await submit('ravi', ravi.attempt.id, browserB).expect(200)).body as LearnerAttempt;
      expect(done).toMatchObject({ status: 'PASSED', passed: true });
      expect(JSON.stringify(done)).not.toMatch(/integrity|TAKEOVER|DUPLICATE_SESSION/i);
      const row = await db.selectFrom('attempts').select(['integrity_score', 'integrity_verdict']).where('id', '=', ravi.attempt.id).executeTakeFirstOrThrow();
      expect(row).toEqual({ integrity_score: 95, integrity_verdict: 'CLEAN' });
    });

    it('refuses a finished attempt', async () => {
      expect((await takeOver('ravi', ravi.attempt.id, randomUUID()).expect(409)).body.error.code).toBe('ATTEMPT_CLOSED');
    });
  });

  describe('who and what can be taken over', () => {
    let priya: Awaited<ReturnType<typeof open>>;

    beforeAll(async () => {
      priya = await open('priya');
    });

    it('refuses someone else’s attempt as not found, and leaves the lock alone', async () => {
      await takeOver('tomas', priya.attempt.id, randomUUID()).expect(404);
      await heartbeat('priya', priya.attempt.id, priya.sessionId).expect(200);
      expect(await eventsOf(priya.attempt.id, 'EXAM_TAKEOVER')).toHaveLength(0);
    });

    it('needs a session id', async () => {
      await http().post(`/api/v1/my/attempts/${priya.attempt.id}/take-over`).set(as('priya')).send({}).expect(400);
      await http().post(`/api/v1/my/attempts/${priya.attempt.id}/take-over`).set(as('priya')).send({ sessionId: 'not-a-uuid' }).expect(400);
    });

    it('a second tab that never takes over is still a second tab (fatal)', async () => {
      const other = randomUUID();
      await heartbeat('priya', priya.attempt.id, other).expect(409);
      for (const q of priya.attempt.questions) {
        advance(60);
        await save('priya', priya.attempt.id, q.key, correct(q.key), priya.sessionId).expect(200);
      }
      const done = (await submit('priya', priya.attempt.id, priya.sessionId).expect(200)).body as LearnerAttempt;
      expect(done.status).toBe('VOIDED');
    });
  });

  describe('two browsers taking over at the same moment', () => {
    it('lets only one win when both read the same holder (compare and set)', async () => {
      const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 2 });
      try {
        const lock = new ExamLock(redis);
        const id = randomUUID();
        expect(await lock.claim(id, 'a')).toBe('HELD');
        const [b, c] = await Promise.all([lock.takeOver(id, 'b', 'a'), lock.takeOver(id, 'c', 'a')]);
        expect([b, c].sort()).toEqual(['CONFLICT', 'MOVED_FROM_ANOTHER']);
        const winner = b === 'MOVED_FROM_ANOTHER' ? 'b' : 'c';
        expect(await lock.holder(id)).toBe(winner);
        expect(await lock.claim(id, 'a')).toBe('MOVED');
        expect(await lock.claim(id, winner === 'b' ? 'c' : 'b')).toBe('TAKEN');
        await lock.release(id);
      } finally {
        redis.disconnect();
      }
    });

    it('through the API: exactly one browser holds the exam afterwards, and every recorded takeover is a real one', async () => {
      const tomas = await open('tomas');
      const b = randomUUID();
      const c = randomUUID();
      const results = await Promise.all([takeOver('tomas', tomas.attempt.id, b), takeOver('tomas', tomas.attempt.id, c)]);
      for (const r of results) {
        expect([200, 409]).toContain(r.status);
        if (r.status === 409) expect(r.body.error.code).toBe('TAKEOVER_CONFLICT');
      }
      const moved = results.filter((r) => r.status === 200 && (r.body as ExamTakeoverResult).movedFromAnother).length;
      expect(moved).toBeGreaterThanOrEqual(1);
      const beats = await Promise.all([heartbeat('tomas', tomas.attempt.id, b), heartbeat('tomas', tomas.attempt.id, c), heartbeat('tomas', tomas.attempt.id, tomas.sessionId)]);
      expect(beats.filter((r) => r.status === 200)).toHaveLength(1);
      expect(beats[2]!.body.error.code).toBe('EXAM_MOVED');
      expect(await eventsOf(tomas.attempt.id, 'EXAM_TAKEOVER')).toHaveLength(moved);
    });
  });

  describe('limits', () => {
    let kiran: Awaited<ReturnType<typeof open>>;

    it(`allows ${TAKEOVERS_PER_WINDOW} takeovers per attempt in 10 minutes, then answers 429`, async () => {
      kiran = await open('kiran');
      for (let i = 0; i < TAKEOVERS_PER_WINDOW; i++) {
        expect(((await takeOver('kiran', kiran.attempt.id, randomUUID()).expect(200)).body as ExamTakeoverResult).movedFromAnother).toBe(true);
      }
      const limited = await takeOver('kiran', kiran.attempt.id, randomUUID()).expect(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(await eventsOf(kiran.attempt.id, 'EXAM_TAKEOVER')).toHaveLength(TAKEOVERS_PER_WINDOW);
    });

    it('shows each takeover to the reviewer, counted under its own label', async () => {
      const kiranAttempt = kiran.attempt;
      const holder = (await eventsOf(kiranAttempt.id, 'EXAM_TAKEOVER')).at(-1)!.payload as { sessionId: string };
      for (const q of kiranAttempt.questions) {
        advance(60);
        await save('kiran', kiranAttempt.id, q.key, correct(q.key), holder.sessionId).expect(200);
      }
      const done = (await submit('kiran', kiranAttempt.id, holder.sessionId).expect(200)).body as LearnerAttempt;
      expect(done.status).toBe('NEEDS_REVIEW');
      const detail = (await http().get(`/api/v1/reviews/${kiranAttempt.id}`).set(as('manager.eng')).expect(200)).body as ReviewDetail;
      expect(detail.integrity).toMatchObject({ score: 75, verdict: 'REVIEW' });
      expect(detail.integrity!.breakdown).toEqual([{ rule: 'EXAM_TAKEOVER', label: 'Moved the exam to another browser', count: 5, pointsLost: 25 }]);
      expect(detail.events.filter((e) => e.type === 'EXAM_TAKEOVER').map((e) => e.label)).toEqual(Array(5).fill('Moved the exam to another browser'));
    });
  });
});
