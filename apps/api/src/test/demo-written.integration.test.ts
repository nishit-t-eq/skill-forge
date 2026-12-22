import type { NestExpressApplication } from '@nestjs/platform-express';
import type { LearnerAttempt, ReviewDetail, ReviewQueueResponse } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { seedWrittenDemo } from '../seed/demo-written';
import { bootApp, login, resetDatabase } from './helpers';

describe('written work demo data (Part 4b)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let ids: { examAttemptId: string; homeworkAttemptId: string };
  const api = () => request(app.getHttpServer());

  beforeAll(async () => {
    const seeded = await resetDatabase();
    db = seeded.db;
    ids = await seedWrittenDemo(db, seeded);
    app = await bootApp();
  });

  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('puts the exam in the manager queue to grade, with drafts and an intact timeline', async () => {
    const sales = (await login(app, 'manager.sales')).token;
    const queue = (await api().get('/api/v1/reviews?filter=grade').set('Authorization', `Bearer ${sales}`).expect(200)).body as ReviewQueueResponse;
    expect(queue.items.map((i) => i.attemptId)).toEqual([ids.examAttemptId]);
    expect(queue.items[0]).toMatchObject({ toGrade: true, moduleType: 'DESCRIPTIVE_EXAM', status: 'GRADING' });
    const detail = (await api().get(`/api/v1/reviews/${ids.examAttemptId}`).set('Authorization', `Bearer ${sales}`).expect(200)).body as ReviewDetail;
    expect(detail.chain).toEqual({ intact: true, brokenAt: null });
    expect(detail.grading).toMatchObject({ kind: 'DESCRIPTIVE_EXAM', canGrade: true, integrityDecisionNeeded: false, pointsPossible: 16 });
    expect(detail.grading!.questions.every((q) => q.answer.length > 0 && q.items.every((i) => i.draftPoints != null))).toBe(true);
  });

  it('shows the returned homework to the learner, and the next attempt starts from it', async () => {
    const nina = (await login(app, 'nina')).token;
    const returned = (await api().get(`/api/v1/my/attempts/${ids.homeworkAttemptId}`).set('Authorization', `Bearer ${nina}`).expect(200)).body as LearnerAttempt;
    expect(returned).toMatchObject({ status: 'FAILED', resultNote: 'Returned' });
    expect(returned.grading?.feedback).toContain('Then hand it in again.');
    const row = await db.selectFrom('attempts').select('enrollment_id').where('id', '=', ids.homeworkAttemptId).executeTakeFirstOrThrow();
    const next = (await api().post(`/api/v1/my/enrollments/${row.enrollment_id}/attempts`).set('Authorization', `Bearer ${nina}`).send({}).expect(201)).body as LearnerAttempt;
    expect(next.attemptNumber).toBe(2);
    expect(next.answers.homework).toContain('I keep it in the CRM only.');
  });
});
