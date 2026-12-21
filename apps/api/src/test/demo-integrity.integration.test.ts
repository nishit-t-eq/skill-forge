import type { NestExpressApplication } from '@nestjs/platform-express';
import type { ReviewDetail, ReviewQueueResponse } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { seedIntegrityDemo } from '../seed/demo-integrity';
import { bootApp, login, resetDatabase } from './helpers';

describe('exam integrity demo data (spec 17.3)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let attempts: Record<string, string>;
  const api = () => request(app.getHttpServer());

  beforeAll(async () => {
    const seeded = await resetDatabase();
    db = seeded.db;
    ({ attempts } = await seedIntegrityDemo(db, seeded));
    app = await bootApp();
  });

  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('scores each scenario to the intended outcome', async () => {
    const rows = await db.selectFrom('attempts').select(['id', 'status', 'integrity_verdict', 'integrity_score']).where('id', 'in', Object.values(attempts)).execute();
    const by = (user: string) => rows.find((r) => r.id === attempts[user])!;
    expect(by('ravi')).toMatchObject({ status: 'PASSED', integrity_verdict: 'CLEAN' });
    expect(by('tomas')).toMatchObject({ status: 'NEEDS_REVIEW', integrity_verdict: 'REVIEW' });
    expect(by('priya')).toMatchObject({ status: 'NEEDS_REVIEW', integrity_verdict: 'REVIEW' });
    expect(by('kiran')).toMatchObject({ status: 'VOIDED', integrity_verdict: 'INVALID' });
    expect(by('liam')).toMatchObject({ status: 'PASSED', integrity_verdict: 'REVIEW' });
    const certs = await db.selectFrom('certificates').innerJoin('enrollments as e', 'e.id', 'certificates.enrollment_id').innerJoin('attempts as a', 'a.enrollment_id', 'e.id').select('a.id').where('a.id', 'in', Object.values(attempts)).execute();
    expect(certs.map((c) => c.id).sort()).toEqual([attempts.ravi, attempts.liam].sort());
  });

  it('fills the review queues with intact timelines', async () => {
    const eng = (await login(app, 'manager.eng')).token;
    const waiting = (await api().get('/api/v1/reviews?filter=waiting').set('Authorization', `Bearer ${eng}`).expect(200)).body as ReviewQueueResponse;
    expect(waiting.items.map((i) => i.attemptId).sort()).toEqual([attempts.tomas, attempts.priya, attempts.kiran].sort());
    const detail = (await api().get(`/api/v1/reviews/${attempts.tomas}`).set('Authorization', `Bearer ${eng}`).expect(200)).body as ReviewDetail;
    expect(detail.chain).toEqual({ intact: true, brokenAt: null });

    const sales = (await login(app, 'manager.sales')).token;
    const decided = (await api().get('/api/v1/reviews?filter=decided').set('Authorization', `Bearer ${sales}`).expect(200)).body as ReviewQueueResponse;
    expect(decided.items.map((i) => i.attemptId)).toEqual([attempts.liam]);
  });
});
