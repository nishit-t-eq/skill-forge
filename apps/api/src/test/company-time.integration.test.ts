import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AssignmentListResponse, BundleSummary, CompanySettingsView, ReportPreview, WeeklyMatrixResponse } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { clock } from '../common/clock';
import type { DB } from '../db/database';
import { bootApp, login, resetDatabase } from './helpers';
import { TEST_NOW } from './setup-clock';

/** 20:00 UTC on Dec 22 is already 01:30 on Dec 23 in Kolkata. */
const LATE_EVENING_UTC = '2026-12-22T20:00:00Z';

/** Company time zone (ADR-030 item 4): business dates follow `tenants.time_zone`, timestamps stay UTC. */
describe('company time zone', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'manager.eng', 'ravi']) tokens[who] = (await login(app, who)).token;
  });
  afterEach(async () => {
    clock.pin(TEST_NOW);
    await http().put('/api/v1/settings/company').set(as('lnd')).send({ timeZone: 'Asia/Kolkata' });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const settings = async () => (await http().get('/api/v1/settings/company').set(as('ravi')).expect(200)).body as CompanySettingsView;
  const setZone = (timeZone: string) => http().put('/api/v1/settings/company').set(as('lnd')).send({ timeZone }).expect(200);

  describe('setting', () => {
    it('defaults to Asia/Kolkata, readable by everyone signed in and on the session', async () => {
      expect(await settings()).toEqual({ timeZone: 'Asia/Kolkata', defaultTimeZone: 'Asia/Kolkata', today: '2026-12-16' });
      const me = await http().get('/api/v1/auth/me').set(as('ravi')).expect(200);
      expect(me.body.companyTimeZone).toBe('Asia/Kolkata');
    });

    it('accepts only IANA zones', async () => {
      for (const timeZone of ['Mars/Olympus_Mons', '', 'GMT+5:30', 'x'.repeat(70)]) {
        const res = await http().put('/api/v1/settings/company').set(as('lnd')).send({ timeZone }).expect(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
      expect((await settings()).timeZone).toBe('Asia/Kolkata');
    });

    it('is changed by L&D Admins and Super Admins only, audited with the old and new zone', async () => {
      await http().put('/api/v1/settings/company').set(as('ravi')).send({ timeZone: 'Europe/London' }).expect(403);
      await http().put('/api/v1/settings/company').set(as('manager.eng')).send({ timeZone: 'Europe/London' }).expect(403);
      const saved = (await setZone('Europe/London')).body as CompanySettingsView;
      expect(saved.timeZone).toBe('Europe/London');
      const audits = await db.selectFrom('audit_logs').selectAll().where('action', '=', 'company_settings.update').where('tenant_id', '=', tenantId).execute();
      expect(audits).toHaveLength(1);
      const details = typeof audits[0]!.details === 'string' ? JSON.parse(audits[0]!.details) : audits[0]!.details;
      expect(details).toMatchObject({ setting: 'time_zone', oldTimeZone: 'Asia/Kolkata', newTimeZone: 'Europe/London' });
      expect(audits[0]!.actor_id).toBe(users.lnd);

      // Saving the same value again changes nothing and writes no entry.
      await setZone('Europe/London');
      await http().put('/api/v1/settings/company').set(as('admin')).send({ timeZone: 'Europe/London' }).expect(200);
      expect(await db.selectFrom('audit_logs').select('id').where('action', '=', 'company_settings.update').execute()).toHaveLength(1);
    });
  });

  describe(`business dates at ${LATE_EVENING_UTC} (Dec 23 in Kolkata)`, () => {
    let assignmentId: string;

    beforeAll(async () => {
      const bundles = (await http().get('/api/v1/bundles').set(as('lnd')).expect(200)).body as BundleSummary[];
      const bundle = bundles.find((b) => b.title.startsWith('ENG-ONBOARD-01'))!;
      const res = await http()
        .post('/api/v1/assignments')
        .set(as('lnd'))
        .send({ assigneeIds: [users.kiran], bundleId: bundle.id, reason: 'SKILL_GAP', startDate: '2026-12-16', dueDate: '2026-12-22', hoursPerDay: 1 })
        .expect(201);
      assignmentId = res.body.assignmentIds[0];
    });

    const overdueIds = async () => {
      const body = (await http().get('/api/v1/assignments').query({ status: 'OVERDUE', pageSize: '100' }).set(as('lnd')).expect(200)).body as AssignmentListResponse;
      return body.items.map((i) => i.id);
    };

    it('counts an assignment due Dec 22 as overdue once it is Dec 23 in the company, not by UTC', async () => {
      clock.pin(LATE_EVENING_UTC);
      expect((await settings()).today).toBe('2026-12-23');
      expect(await overdueIds()).toContain(assignmentId);
      const all = (await http().get('/api/v1/assignments').query({ personId: users.kiran!, pageSize: '100' }).set(as('lnd')).expect(200)).body as AssignmentListResponse;
      expect(all.items.find((i) => i.id === assignmentId)?.overdue).toBe(true);

      // The same moment is still Dec 22 in UTC: due today, not overdue.
      await setZone('UTC');
      expect((await settings()).today).toBe('2026-12-22');
      expect(await overdueIds()).not.toContain(assignmentId);
    });

    it('uses the company date for the employee progress report and its file name', async () => {
      clock.pin(LATE_EVENING_UTC);
      const preview = (await http().get('/api/v1/reports/employee-progress').query({ status: 'OVERDUE' }).set(as('lnd')).expect(200)).body as ReportPreview;
      const kiran = preview.rows.filter((r) => r.dueDate === '2026-12-22');
      expect(kiran.length).toBeGreaterThan(0);
      expect(kiran.every((r) => r.daysOverdue === 1)).toBe(true);
      const file = await http().get('/api/v1/reports/employee-progress/export').query({ format: 'csv' }).set(as('lnd')).expect(200);
      expect(file.headers['content-disposition']).toContain('as-of-2026-12-23');
    });

    it('opens the Weekly Matrix on the company week', async () => {
      // Sunday 20:00 UTC is already Monday Dec 28 in Kolkata: the matrix opens on the new week.
      clock.pin('2026-12-27T20:00:00Z');
      const kolkata = (await http().get('/api/v1/matrix/weekly').set(as('manager.eng')).expect(200)).body as WeeklyMatrixResponse;
      expect(kolkata.weekStart).toBe('2026-12-28');
      await setZone('Europe/London');
      const london = (await http().get('/api/v1/matrix/weekly').set(as('manager.eng')).expect(200)).body as WeeklyMatrixResponse;
      expect(london.weekStart).toBe('2026-12-21');
    });

    it('filters the audit log by whole company days', async () => {
      clock.pin(LATE_EVENING_UTC);
      const at = new Date(LATE_EVENING_UTC);
      await db
        .insertInto('audit_logs')
        .values({ tenant_id: tenantId, actor_id: users.lnd!, actor_email: 'lnd@test', action: 'test.company_day', resource_type: 'test', resource_id: 'x', details: '{}', created_at: at })
        .execute();
      const on = async (day: string) =>
        (await http().get('/api/v1/audit-logs').query({ action: 'test.company_day', from: day, to: day }).set(as('admin')).expect(200)).body.entries.length as number;
      expect(await on('2026-12-23')).toBe(1);
      expect(await on('2026-12-22')).toBe(0);
    });
  });
});
