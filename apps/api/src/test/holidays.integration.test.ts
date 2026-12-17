import type { NestExpressApplication } from '@nestjs/platform-express';
import type { BundleSummary, PublicHoliday, WeeklyMatrixResponse } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { bootApp, login, resetDatabase } from './helpers';

/** ADR-008: 8-hour days, Monday to Friday, excluding public holidays. */
describe('public holidays and the working calendar', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tokens: Record<string, string>;

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
    app = await bootApp();
    tokens = {};
    for (const who of ['admin', 'lnd', 'manager.eng', 'ravi']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const auth = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const matrix = async (weekStart: string) =>
    (await http().get(`/api/v1/matrix/weekly?weekStart=${weekStart}`).set(auth('manager.eng')).expect(200)).body as WeeklyMatrixResponse;
  const row = (m: WeeklyMatrixResponse, id: string) => m.rows.find((r) => r.user.id === id)!;

  it('lets every signed-in user read the calendar', async () => {
    const res = await http().get('/api/v1/holidays?year=2026').set(auth('ravi')).expect(200);
    expect((res.body as PublicHoliday[]).map((h) => [h.date, h.name])).toEqual([['2026-12-25', 'Christmas Day']]);
    await http().get('/api/v1/holidays').expect(401);
  });

  it('gives a holiday no capacity and shortens the working week', async () => {
    const m = await matrix('2026-12-21');
    expect(m.holidays.map((h) => h.date)).toEqual(['2026-12-25']);
    const kiran = row(m, users.kiran!);
    expect(kiran.days[4]).toMatchObject({ date: '2026-12-25', holiday: 'Christmas Day', capacityHours: 0, freeHours: 0, overbookedHours: 0 });
    expect(kiran.days[0]).toMatchObject({ capacityHours: 8, holiday: null, freeHours: 8 });
    expect(kiran.summary).toMatchObject({ capacityHours: 32, benchHours: 32, label: 'Bench: 32h' });
  });

  it('keeps the reference week at 8 hours a day', async () => {
    const m = await matrix('2026-12-14');
    expect(m.holidays).toEqual([]);
    expect(row(m, users.ravi!).summary).toMatchObject({ capacityHours: 40, deployedHours: 24, benchHours: 16 });
  });

  it('skips public holidays when scheduling training', async () => {
    const bundles = (await http().get('/api/v1/bundles').set(auth('manager.eng')).expect(200)).body as BundleSummary[];
    const bundleId = bundles.find((b) => b.title.startsWith('AI-TOOL-USAGE'))!.id;
    // AI tools is 1.5h: 1h on Thursday 24, Friday 25 is a holiday, then the weekend, then 0.5h on Monday 28.
    const body = { assigneeIds: [users.kiran], bundleId, reason: 'BENCH', startDate: '2026-12-24', hoursPerDay: 1 };
    const res = await http().post('/api/v1/assignments').set(auth('manager.eng')).send(body).expect(201);
    expect(res.body.results[0]).toMatchObject({ finishDate: '2026-12-28', bookedDays: 2 });
    const dates = await db
      .selectFrom('learning_schedule_blocks')
      .select('schedule_date')
      .where('user_id', '=', users.kiran!)
      .where('schedule_date', '>=', '2026-12-24')
      .orderBy('schedule_date')
      .execute();
    expect(dates.map((d) => d.schedule_date)).toEqual(['2026-12-24', '2026-12-28']);
  });

  it('never books more training than the bench hours of the day', async () => {
    const bundles = (await http().get('/api/v1/bundles').set(auth('manager.eng')).expect(200)).body as BundleSummary[];
    // SALES-CERT-01 is 8h; asking for 9h a day still books only the 8h of bench Kiran has on Tuesday 22.
    const sales = bundles.find((b) => b.title.startsWith('SALES-CERT-01'))!;
    const body = { assigneeIds: [users.kiran], bundleId: sales.id, reason: 'BENCH', startDate: '2026-12-22' };
    const res = await http().post('/api/v1/assignments').set(auth('manager.eng')).send({ ...body, hoursPerDay: 9 }).expect(201);
    expect(res.body.results[0]).toMatchObject({ bookedDays: 1, scheduledHours: 8, finishDate: '2026-12-22' });
    const day = row(await matrix('2026-12-21'), users.kiran!).days[1]!;
    expect(day).toMatchObject({ freeHours: 0, overbookedHours: 0 });
    const tooLong = await http().post('/api/v1/assignments').set(auth('manager.eng')).send({ ...body, hoursPerDay: 13 }).expect(400);
    expect(tooLong.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('lets admins add and remove holidays, with audit entries, and flags training already planned that day', async () => {
    await http().post('/api/v1/holidays').set(auth('manager.eng')).send({ date: '2026-12-28', name: 'Company Day' }).expect(403);

    const created = await http().post('/api/v1/holidays').set(auth('lnd')).send({ date: '2026-12-28', name: 'Company Day' }).expect(201);
    expect(created.body).toMatchObject({ date: '2026-12-28', name: 'Company Day', affectedTrainingBlocks: 1 });

    const kiran = row(await matrix('2026-12-28'), users.kiran!);
    expect(kiran.days[0]).toMatchObject({ holiday: 'Company Day', capacityHours: 0, overbookedHours: 0.5 });
    expect(kiran.summary.overbookedHours).toBe(0.5);

    const dup = await http().post('/api/v1/holidays').set(auth('admin')).send({ date: '2026-12-28', name: 'Again' }).expect(409);
    expect(dup.body.error.code).toBe('HOLIDAY_EXISTS');
    const weekend = await http().post('/api/v1/holidays').set(auth('admin')).send({ date: '2026-12-26', name: 'Saturday' }).expect(422);
    expect(weekend.body.error.code).toBe('WEEKEND_DATE');
    await http().post('/api/v1/holidays').set(auth('admin')).send({ date: '2026-02-30', name: 'Nope' }).expect(400);

    await http().delete(`/api/v1/holidays/${created.body.id}`).set(auth('manager.eng')).expect(403);
    await http().delete(`/api/v1/holidays/${created.body.id}`).set(auth('admin')).expect(204);
    await http().delete(`/api/v1/holidays/${created.body.id}`).set(auth('admin')).expect(404);

    const actions = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('resource_id', '=', created.body.id as string)
      .orderBy('created_at')
      .execute();
    expect(actions.map((a) => a.action)).toEqual(['holiday.create', 'holiday.delete']);
  });

  it('gives holiday management to Super Admin and L&D Admin only', async () => {
    const roles = await db.selectFrom('roles').select(['code', 'permissions']).execute();
    for (const r of roles) {
      const perms = r.permissions as unknown as string[];
      expect(perms.includes('holiday:manage')).toBe(['SUPER_ADMIN', 'LND_ADMIN'].includes(r.code));
    }
  });
});
