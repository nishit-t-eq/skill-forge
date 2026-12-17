import type { NestExpressApplication } from '@nestjs/platform-express';
import type { BundleSummary, CreateAssignmentResponse, UserListItem, WeeklyMatrixResponse, WorkPatternsResponse } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { bootApp, fillWithProjects, login, resetDatabase } from './helpers';

/** ADR-009: per-employee working hours and bench-only scheduling. */
describe('work patterns and bench-only scheduling', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tokens: Record<string, string>;
  let bundleId: string;
  let engBundleId: string;

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
    app = await bootApp();
    tokens = {};
    for (const who of ['admin', 'lnd', 'manager.eng', 'manager.sales']) tokens[who] = (await login(app, who)).token;
    const bundles = (await http().get('/api/v1/bundles').set(auth('manager.eng')).expect(200)).body as BundleSummary[];
    bundleId = bundles.find((b) => b.title.startsWith('AI-TOOL-USAGE'))!.id;
    engBundleId = bundles.find((b) => b.title.startsWith('ENG-ONBOARD-01'))!.id;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const auth = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const matrix = async (who: string, weekStart: string) =>
    (await http().get(`/api/v1/matrix/weekly?weekStart=${weekStart}`).set(auth(who)).expect(200)).body as WeeklyMatrixResponse;
  const row = (m: WeeklyMatrixResponse, id: string) => m.rows.find((r) => r.user.id === id)!;
  const assign = (who: string, body: Record<string, unknown>) =>
    http().post('/api/v1/assignments').set(auth(who)).send({ bundleId, reason: 'BENCH', ...body });

  describe('bench-only scheduling', () => {
    it('skips days fully on projects and books the course hours into bench time, two courses on one day if needed', async () => {
      // ENG-ONBOARD-01: Git 3h + Security 1.5h + AI tools 1.5h = 6h. Ravi is on projects Monday to Wednesday.
      const res = await assign('manager.eng', { assigneeIds: [users.ravi], bundleId: engBundleId, startDate: '2026-12-14', hoursPerDay: 4 }).expect(201);
      const [result] = (res.body as CreateAssignmentResponse).results;
      expect(result).toMatchObject({ userId: users.ravi, requiredHours: 6, scheduledHours: 6, shortfallHours: 0, bookedDays: 2, finishDate: '2026-12-18' });

      const ravi = row(await matrix('manager.eng', '2026-12-14'), users.ravi!);
      expect(ravi.days.map((d) => d.blocks.filter((b) => b.kind === 'LEARNING').length)).toEqual([0, 0, 0, 2, 2]);
      expect(ravi.summary).toMatchObject({ deployedHours: 24, trainingHours: 6, benchHours: 10, overbookedHours: 0 });
      const saved = await db.selectFrom('assignments').select(['end_date', 'due_date']).where('id', '=', result!.assignmentId).executeTakeFirstOrThrow();
      expect(saved).toEqual({ end_date: '2026-12-18', due_date: null });
    });

    it('books only the bench hours left on a part-project day', async () => {
      const res = await assign('manager.eng', { assigneeIds: [users.kiran], bundleId: engBundleId, startDate: '2026-12-14', hoursPerDay: 6 }).expect(201);
      expect((res.body as CreateAssignmentResponse).results[0]).toMatchObject({ scheduledHours: 6, shortfallHours: 0 });
      const kiran = row(await matrix('manager.eng', '2026-12-14'), users.kiran!);
      expect(kiran.days[0]).toMatchObject({ freeHours: 0, overbookedHours: 0 });
      expect(kiran.summary.overbookedHours).toBe(0);
    });

    it('creates nothing when one of several employees has no bench time in the next 26 weeks', async () => {
      const unfill = await fillWithProjects(db, users.priya!, '2026-12-14');
      try {
        const before = await db.selectFrom('assignments').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
        const res = await assign('manager.eng', { assigneeIds: [users.nina, users.priya], startDate: '2026-12-14', hoursPerDay: 2 }).expect(422);
        expect(res.body.error).toMatchObject({ code: 'NOT_ENOUGH_BENCH_TIME', details: { userId: users.priya, scheduledHours: 0 } });
        const after = await db.selectFrom('assignments').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
        expect(Number(after.n)).toBe(Number(before.n));
      } finally {
        await unfill();
      }
    });
  });

  describe('per-employee working hours', () => {
    it('shows a part-time employee with their own capacity', async () => {
      const sofia = row(await matrix('manager.sales', '2026-12-14'), users.sofia!);
      expect(sofia.days.map((d) => d.capacityHours)).toEqual([4, 4, 4, 4, 4]);
      expect(sofia.summary).toMatchObject({ capacityHours: 20, trainingHours: 15, benchHours: 5 });
    });

    it('schedules a part-time employee within their shorter day', async () => {
      // Sofia works 4h days and already has 3h of training a day: 1h of bench is left each day.
      const res = await assign('manager.sales', { assigneeIds: [users.sofia], startDate: '2026-12-14', hoursPerDay: 2 }).expect(201);
      expect((res.body as CreateAssignmentResponse).results[0]).toMatchObject({ scheduledHours: 1.5, bookedDays: 2, finishDate: '2026-12-15' });
      const sofia = row(await matrix('manager.sales', '2026-12-14'), users.sofia!);
      expect(sofia.summary.overbookedHours).toBe(0);
    });

    it('lists working hours with the people list', async () => {
      const list = (await http().get('/api/v1/users').set(auth('admin')).expect(200)).body as UserListItem[];
      const hoursOf = (id: string) => list.find((u) => u.id === id)!.workHours;
      expect(hoursOf(users.sofia!)).toEqual([4, 4, 4, 4, 4]);
      expect(hoursOf(users.kiran!)).toEqual([8, 8, 8, 8, 8]);
    });

    it('applies a change from its start date only, and records it in the audit log', async () => {
      await http()
        .put(`/api/v1/users/${users.tomas}/work-pattern`)
        .set(auth('lnd'))
        .send({ hours: [6, 6, 6, 6, 6], effectiveFrom: '2026-12-22' })
        .expect(200);

      const before = row(await matrix('manager.eng', '2026-12-14'), users.tomas!);
      expect(before.summary.capacityHours).toBe(40);
      const after = row(await matrix('manager.eng', '2026-12-21'), users.tomas!);
      // Mon 8 (before the change), Tue–Thu 6, Fri 25 December is a public holiday.
      expect(after.days.map((d) => d.capacityHours)).toEqual([8, 6, 6, 6, 0]);
      expect(after.summary.capacityHours).toBe(26);

      const audit = await db
        .selectFrom('audit_logs')
        .select(['action', 'details'])
        .where('resource_id', '=', users.tomas!)
        .where('action', '=', 'work_pattern.set')
        .executeTakeFirstOrThrow();
      expect(audit.details).toMatchObject({ effectiveFrom: '2026-12-22', hours: [6, 6, 6, 6, 6], previousHours: [8, 8, 8, 8, 8] });
    });

    it('replaces a pattern saved for the same start date, and lists history newest first', async () => {
      await http()
        .put(`/api/v1/users/${users.tomas}/work-pattern`)
        .set(auth('admin'))
        .send({ hours: [7, 7, 7, 7, 0], effectiveFrom: '2026-12-22' })
        .expect(200);
      await http()
        .put(`/api/v1/users/${users.tomas}/work-pattern`)
        .set(auth('admin'))
        .send({ hours: [8, 8, 8, 8, 8], effectiveFrom: '2027-01-04' })
        .expect(200);
      const res = (await http().get(`/api/v1/users/${users.tomas}/work-patterns`).set(auth('admin')).expect(200)).body as WorkPatternsResponse;
      expect(res.patterns.map((p) => [p.effectiveFrom, p.hours])).toEqual([
        ['2027-01-04', [8, 8, 8, 8, 8]],
        ['2026-12-22', [7, 7, 7, 7, 0]],
      ]);
    });

    it('lets only admins change hours, and managers read only their own team', async () => {
      const body = { hours: [4, 4, 4, 4, 4], effectiveFrom: '2026-12-21' };
      await http().put(`/api/v1/users/${users.kiran}/work-pattern`).set(auth('manager.eng')).send(body).expect(403);
      await http().get(`/api/v1/users/${users.kiran}/work-patterns`).set(auth('manager.eng')).expect(200);
      await http().get(`/api/v1/users/${users.sofia}/work-patterns`).set(auth('manager.eng')).expect(404);
      await http().put(`/api/v1/users/${newId()}/work-pattern`).set(auth('admin')).send(body).expect(404);
    });

    it('validates the hours', async () => {
      const put = (body: object) => http().put(`/api/v1/users/${users.kiran}/work-pattern`).set(auth('admin')).send(body);
      await put({ hours: [8, 8, 8, 8], effectiveFrom: '2026-12-21' }).expect(400);
      await put({ hours: [13, 8, 8, 8, 8], effectiveFrom: '2026-12-21' }).expect(400);
      await put({ hours: [7.3, 8, 8, 8, 8], effectiveFrom: '2026-12-21' }).expect(400);
      await put({ hours: [8, 8, 8, 8, 8], effectiveFrom: '2026-02-30' }).expect(400);
    });
  });
});
