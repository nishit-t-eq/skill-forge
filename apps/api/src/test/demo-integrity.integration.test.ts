import type { NestExpressApplication } from '@nestjs/platform-express';
import type { ReviewDetail, ReviewFilter, ReviewQueueResponse, ReviewSummary } from '@skillforge/shared';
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
  it('pages the queue in the database: same items, order and counts as one big page, filtered by the rules the items show (TD-50)', async () => {
    const filters: ReviewFilter[] = ['waiting', 'grade', 'overdue', 'decided', 'all'];
    for (const who of ['manager.eng', 'manager.sales', 'lnd', 'admin', 'auditor']) {
      const token = (await login(app, who)).token;
      const get = async (filter: ReviewFilter, page: number, pageSize: number) =>
        (await api().get(`/api/v1/reviews?filter=${filter}&page=${page}&pageSize=${pageSize}`).set('Authorization', `Bearer ${token}`).expect(200)).body as ReviewQueueResponse;
      const whole: Partial<Record<ReviewFilter, ReviewQueueResponse>> = {};
      for (const filter of filters) {
        const big = await get(filter, 1, 100);
        whole[filter] = big;
        expect(big).toMatchObject({ filter, page: 1, pageSize: 100, pageCount: Math.max(1, Math.ceil(big.total / 100)) });
        expect(big.items).toHaveLength(big.total);
        const paged: string[] = [];
        for (let n = 1; n <= big.total; n++) {
          const one = await get(filter, n, 1);
          expect(one).toMatchObject({ total: big.total, page: n, pageSize: 1, pageCount: big.total });
          paged.push(...one.items.map((i) => i.attemptId));
        }
        expect(paged, `${who} ${filter}`).toEqual(big.items.map((i) => i.attemptId));
        const past = await get(filter, big.total + 1, 1);
        expect(past).toMatchObject({ items: [], total: big.total });
      }
      const ids = (r: ReviewQueueResponse | undefined) => (r?.items ?? []).map((i) => i.attemptId).sort();
      const all = whole.all!.items;
      const undecided = all.filter((i) => !i.decision);
      if (who === 'auditor') {
        expect(all.every((i) => i.decision)).toBe(true);
        expect(whole.waiting!.total + whole.overdue!.total + whole.grade!.total).toBe(0);
        continue;
      }
      expect(ids(whole.decided)).toEqual(all.filter((i) => i.decision).map((i) => i.attemptId).sort());
      expect(ids(whole.overdue)).toEqual(undecided.filter((i) => i.overdue).map((i) => i.attemptId).sort());
      // Waiting: undecided, and at least everything overdue, without a manager, or decidable by this viewer.
      const waiting = new Set(ids(whole.waiting));
      expect(whole.waiting!.items.every((i) => !i.decision)).toBe(true);
      for (const i of undecided.filter((x) => x.overdue || x.noManager || x.canDecide)) expect(waiting.has(i.attemptId)).toBe(true);
      expect(ids(whole.grade)).toEqual(whole.waiting!.items.filter((i) => i.status === 'GRADING').map((i) => i.attemptId).sort());
      // The badge counts the waiting items this viewer can decide.
      const summary = (await api().get('/api/v1/reviews/summary').set('Authorization', `Bearer ${token}`).expect(200)).body as ReviewSummary;
      const decidable = whole.waiting!.items.filter((i) => i.canDecide);
      expect(summary, who).toEqual({ waiting: decidable.length, overdue: decidable.filter((i) => i.overdue).length });
    }
  });
});
