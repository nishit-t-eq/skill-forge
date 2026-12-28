import type { NestExpressApplication } from '@nestjs/platform-express';
import type { WeeklyMatrixResponse } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { bootApp, login, resetDatabase } from './helpers';

const WEEK = '/api/v1/matrix/weekly?weekStart=2026-12-14';

describe('weekly matrix', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tokens: Record<string, string>;

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
    app = await bootApp();
    tokens = {};
    for (const who of ['admin', 'manager.eng', 'manager.sales', 'ravi', 'auditor', 'lnd']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const get = (who: string, url = WEEK) => request(app.getHttpServer()).get(url).set('authorization', `Bearer ${tokens[who]}`);
  const names = (body: WeeklyMatrixResponse) => body.rows.map((r) => r.user.fullName);

  it('reproduces the reference week for the engineering manager', async () => {
    const res = await get('manager.eng').expect(200);
    const body = res.body as WeeklyMatrixResponse;
    expect(body.days).toEqual(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
    expect(body.holidays).toEqual([]);
    const byName = Object.fromEntries(body.rows.map((r) => [r.user.fullName, r]));
    expect(byName['RAVI KUMAR SHAH']!.summary).toMatchObject({ deployedHours: 24, benchHours: 16, label: 'Deployed: 24h · Bench: 16h' });
    expect(byName['PRIYA MEHRA DESAI']!.summary.label).toBe('Fully Deployed (40h)');
    expect(byName['TOMAS LINDQVIST']!.summary.label).toBe('Fully Deployed (40h)');
    expect(byName['KIRAN JOSHI']!.summary).toMatchObject({ deployedHours: 3, benchHours: 37 });
    expect(byName['OMAR FARUK']!.summary).toMatchObject({ trainingHours: 20, benchHours: 20 });
    expect(byName['RAVI KUMAR SHAH']!.days[3]!.blocks).toEqual([]);
    expect(byName['RAVI KUMAR SHAH']!.days[0]!.blocks.map((b) => `${b.title} ${b.hours}`)).toEqual(['Bluefin Analytics 4', 'Northwind Portal 4']);
    expect(byName['NINA PETROVA']!.hasOverdue).toBe(true);
  });

  it('limits a manager to their direct reports', async () => {
    const eng = names((await get('manager.eng').expect(200)).body);
    expect(eng).not.toContain('SOFIA ROSSI');
    expect(eng).not.toContain('LIAM OCONNOR');
    const sales = names((await get('manager.sales').expect(200)).body);
    expect(sales.sort()).toEqual(['LIAM OCONNOR', 'SOFIA ROSSI']);
  });

  it('shows every resource to tenant-wide roles and never lists non-resources', async () => {
    for (const who of ['admin', 'lnd', 'auditor']) {
      const body = (await get(who).expect(200)).body as WeeklyMatrixResponse;
      expect(body.rows).toHaveLength(8);
      expect(names(body)).not.toContain('MARCUS REID');
      expect(body.filters.managers.map((m) => m.fullName)).toEqual(['DANIELA CRUZ', 'MARCUS REID']);
    }
  });

  it('forbids employees', async () => {
    const res = await get('ravi').expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('filters by status, stack, manager and search', async () => {
    const bench = names((await get('admin', `${WEEK}&status=BENCH_ONLY`).expect(200)).body);
    expect(bench.sort()).toEqual(['KIRAN JOSHI', 'NINA PETROVA', 'RAVI KUMAR SHAH']);
    const inProgress = names((await get('admin', `${WEEK}&status=IN_PROGRESS`).expect(200)).body);
    expect(inProgress.sort()).toEqual(['OMAR FARUK', 'SOFIA ROSSI']);
    expect(names((await get('admin', `${WEEK}&status=OVERDUE`).expect(200)).body)).toEqual(['NINA PETROVA']);
    expect(names((await get('admin', `${WEEK}&stack=${encodeURIComponent('SEO & Organic')}`).expect(200)).body)).toEqual(['TOMAS LINDQVIST']);
    expect(names((await get('admin', `${WEEK}&managerId=${users.mgrSales}`).expect(200)).body)).toHaveLength(2);
    expect(names((await get('admin', `${WEEK}&q=priya`).expect(200)).body)).toEqual(['PRIYA MEHRA DESAI']);
  });

  it('normalises any date to its Monday and validates input', async () => {
    const res = await get('admin', '/api/v1/matrix/weekly?weekStart=2026-12-17').expect(200);
    expect(res.body.weekStart).toBe('2026-12-14');
    await get('admin', '/api/v1/matrix/weekly?weekStart=17-12-2026').expect(400);
    await get('admin', '/api/v1/matrix/weekly?status=EVERYTHING').expect(400);
  });
  it('lowers capacity for approved leave, shows markers, and leaves the time of uncounted bookings free (ADR-033)', async () => {
    const tenantId = (await db.selectFrom('users').select('tenant_id').where('id', '=', users.kiran!).executeTakeFirstOrThrow()).tenant_id;
    const before = (await get('admin').expect(200)).body as WeeklyMatrixResponse;
    const kiranBefore = before.rows.find((r) => r.user.id === users.kiran)!;
    await db
      .insertInto('user_absences')
      .values([
        { id: newId(), tenant_id: tenantId, user_id: users.kiran!, absence_date: '2026-12-17', portion: 'FULL', status: 'APPROVED' },
        { id: newId(), tenant_id: tenantId, user_id: users.kiran!, absence_date: '2026-12-18', portion: 'HALF', status: 'APPROVED' },
        { id: newId(), tenant_id: tenantId, user_id: users.kiran!, absence_date: '2026-12-16', portion: 'FULL', status: 'PENDING' },
      ])
      .execute();
    await db
      .insertInto('resource_allocations')
      .values({ id: newId(), tenant_id: tenantId, user_id: users.kiran!, allocation_date: '2026-12-15', project_name: 'Delta', hours: 8, counts_as_work: 0, note: 'Held until 2027-02-05', source: 'RESOURCE_SYNC' })
      .execute();
    try {
      const body = (await get('admin').expect(200)).body as WeeklyMatrixResponse;
      const kiran = body.rows.find((r) => r.user.id === users.kiran)!;
      const day = (d: string) => kiran.days.find((x) => x.date === d)!;
      expect(day('2026-12-17')).toMatchObject({ capacityHours: 0, leave: { portion: 'FULL' } });
      expect(day('2026-12-18')).toMatchObject({ capacityHours: 4, leave: { portion: 'HALF' } });
      expect(day('2026-12-16').capacityHours).toBe(8);
      expect(day('2026-12-16').markers).toEqual([{ kind: 'LEAVE_REQUESTED', title: 'Leave requested', hours: 0, note: 'Not approved yet; time not taken off' }]);
      expect(day('2026-12-15').markers).toEqual([{ kind: 'HELD', title: 'Delta', hours: 8, note: 'Held until 2027-02-05' }]);
      expect(day('2026-12-15').blocks.some((b) => b.title === 'Delta')).toBe(false);
      expect(kiran.summary.capacityHours).toBe(kiranBefore.summary.capacityHours - 12);
      expect(kiran.summary.deployedHours).toBe(kiranBefore.summary.deployedHours);
      // The sync is off in this test: no data age is shown.
      expect(body.trackerData).toBeUndefined();
    } finally {
      await db.deleteFrom('user_absences').where('user_id', '=', users.kiran!).execute();
      await db.deleteFrom('resource_allocations').where('user_id', '=', users.kiran!).where('project_name', '=', 'Delta').execute();
    }
  });
});
