import type { NestExpressApplication } from '@nestjs/platform-express';
import { EXPORT_ROW_LIMIT, type CertificateListResponse, type ReportPreview, type ReportRow, type WeeklyMatrixResponse } from '@skillforge/shared';
import ExcelJS from 'exceljs';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { bootApp, login, resetDatabase } from './helpers';
import { clock } from '../common/clock';

const WEEK = { from: '2026-12-14', to: '2026-12-18' };

/** Collects a binary response body (for Excel files). */
function binary(res: request.Response, cb: (err: Error | null, body: Buffer) => void) {
  const parts: Buffer[] = [];
  res.on('data', (c: Buffer) => parts.push(c));
  res.on('end', () => cb(null, Buffer.concat(parts)));
}

describe('reports and exports (ADR-019)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng', 'manager.sales', 'omar']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const preview = async (who: string, report: string, query: Record<string, string> = {}) =>
    (await http().get(`/api/v1/reports/${report}`).query(query).set(as(who)).expect(200)).body as ReportPreview;
  const byName = (rows: ReportRow[], name: string, key = 'employee') => rows.filter((r) => r[key] === name);

  describe('access', () => {
    it('gives learners no reports and no exports', async () => {
      await http().get('/api/v1/reports/employee-progress').set(as('omar')).expect(403);
      await http().get('/api/v1/reports/employee-progress/export?format=csv').set(as('omar')).expect(403);
      await http().get('/api/v1/reports/weekly-matrix/export?format=csv').set(as('omar')).expect(403);
    });

    it('answers 404 for an unknown report, and 400 for a bad format or date range', async () => {
      await http().get('/api/v1/reports/payroll').set(as('lnd')).expect(404);
      await http().get('/api/v1/reports/weekly-matrix').set(as('lnd')).expect(404);
      await http().get('/api/v1/reports/employee-progress/export?format=docx').set(as('lnd')).expect(400);
      await http().get('/api/v1/reports/bench-utilization').query({ from: '2026-12-18', to: '2026-12-14' }).set(as('lnd')).expect(400);
    });

    it('keeps the audit log export to tenant-wide readers of the audit log', async () => {
      expect((await preview('auditor', 'audit-log')).total).toBeGreaterThan(0);
      await http().get('/api/v1/reports/audit-log').set(as('manager.eng')).expect(404);
      await http().get('/api/v1/reports/audit-log/export?format=csv').set(as('manager.eng')).expect(404);
    });

    it('shows managers their own team only, without themselves', async () => {
      const mine = await preview('manager.eng', 'employee-progress');
      const names = new Set(mine.rows.map((r) => r.employee));
      expect(names).toEqual(new Set(['OMAR FARUK', 'NINA PETROVA', 'KIRAN JOSHI', 'PRIYA MEHRA DESAI']));
      expect(mine.options.managers.map((m) => m.fullName)).toEqual(['MARCUS REID']);
      // Another manager's id simply finds nobody.
      expect((await preview('manager.eng', 'employee-progress', { managerId: users.mgrSales! })).total).toBe(0);
      const bench = await preview('manager.sales', 'bench-utilization', WEEK);
      expect(bench.rows.map((r) => r.employee)).toEqual(['LIAM OCONNOR', 'SOFIA ROSSI']);
    });
  });

  describe('employee progress', () => {
    it('lists each employee and course with status, best score, attempts and days overdue', async () => {
      const p = await preview('lnd', 'employee-progress');
      const enrollments = await db
        .selectFrom('enrollments as e')
        .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('a.tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow();
      expect(p.total).toBe(Number(enrollments.n));
      expect(p.columns.map((c) => c.key)).toContain('daysOverdue');

      const liam = byName(p.rows, 'LIAM OCONNOR').find((r) => r.course === 'Security Awareness')!;
      expect(liam).toMatchObject({ status: 'Passed', progressPct: 100, bestScore: 85, attemptsUsed: 2, attemptsAllowed: '3', dueDate: '2026-12-31', daysOverdue: 0 });
      const nina = byName(p.rows, 'NINA PETROVA').find((r) => r.course === 'Security Awareness')!;
      expect(nina).toMatchObject({ status: 'In progress', dueDate: '2026-12-11' });
      expect(nina.daysOverdue).toBeGreaterThan(0);
      // Flashcards have no test: attempts are blank.
      expect(byName(p.rows, 'SOFIA ROSSI').find((r) => r.course === 'Sales Objection Terms')).toMatchObject({ attemptsUsed: null, attemptsAllowed: null });
    });

    it('filters by due date, status, stack and department', async () => {
      const all = await preview('lnd', 'employee-progress');
      const overdue = await preview('lnd', 'employee-progress', { status: 'OVERDUE' });
      expect(overdue.rows.map((r) => r.employee)).toContain('NINA PETROVA');
      expect(overdue.rows).toEqual(all.rows.filter((r) => Number(r.daysOverdue) > 0));
      const week = await preview('lnd', 'employee-progress', { dueFrom: '2026-12-18', dueTo: '2026-12-18' });
      expect(new Set(week.rows.map((r) => r.employee))).toEqual(new Set(['OMAR FARUK', 'SOFIA ROSSI']));
      expect((await preview('lnd', 'employee-progress', { stack: 'Sales' })).rows.every((r) => r.stack === 'Sales')).toBe(true);
      const dept = (await preview('lnd', 'employee-progress')).options.departments.find((d) => d.name === 'Python Developers')!;
      expect(new Set((await preview('lnd', 'employee-progress', { departmentId: dept.id })).rows.map((r) => r.employee))).toEqual(new Set(['PRIYA MEHRA DESAI']));
    });
  });

  describe('bench utilization', () => {
    it('uses the Weekly Matrix hours for the demo week', async () => {
      const p = await preview('lnd', 'bench-utilization', WEEK);
      const row = (name: string) => byName(p.rows, name)[0]!;
      expect(row('OMAR FARUK')).toMatchObject({
        capacityHours: 40,
        projectHours: 0,
        benchAvailableHours: 40,
        trainingScheduledHours: 20,
        trainingCompletedHours: 8,
        benchUnusedHours: 20,
        utilizationPct: 50,
        nothingAssigned: 'No',
      });
      expect(row('SOFIA ROSSI')).toMatchObject({ capacityHours: 20, benchAvailableHours: 20, trainingScheduledHours: 15, trainingCompletedHours: 3, utilizationPct: 75 });
      expect(row('RAVI KUMAR SHAH')).toMatchObject({ projectHours: 24, benchAvailableHours: 16, trainingScheduledHours: 0, utilizationPct: 0, nothingAssigned: 'Yes' });
      expect(row('PRIYA MEHRA DESAI')).toMatchObject({ benchAvailableHours: 0, utilizationPct: null, nothingAssigned: 'No' });
      expect(p.unassigned!.map((u) => u.fullName)).toEqual(['KIRAN JOSHI', 'NINA PETROVA', 'RAVI KUMAR SHAH']);

      // Same training and bench hours as the matrix for that week.
      const matrix = (await http().get('/api/v1/matrix/weekly?weekStart=2026-12-14').set(as('lnd')).expect(200)).body as WeeklyMatrixResponse;
      for (const m of matrix.rows) {
        const r = byName(p.rows, m.user.fullName)[0]!;
        expect(r.trainingScheduledHours).toBe(m.summary.trainingHours);
        expect(r.benchUnusedHours).toBe(m.summary.benchHours);
        expect(r.capacityHours).toBe(m.summary.capacityHours);
      }

      const only = await preview('lnd', 'bench-utilization', { ...WEEK, onlyUnassigned: 'true' });
      expect(only.rows.map((r) => r.employee)).toEqual(['KIRAN JOSHI', 'NINA PETROVA', 'RAVI KUMAR SHAH']);
    });

    it('counts no hours on a public holiday', async () => {
      const p = await preview('lnd', 'bench-utilization', { from: '2026-12-21', to: '2026-12-25' });
      expect(byName(p.rows, 'NINA PETROVA')[0]).toMatchObject({ capacityHours: 32, benchAvailableHours: 32 });
    });
  });

  describe('course effectiveness', () => {
    it('summarises enrollments, completion, attempts and scores per course', async () => {
      const p = await preview('lnd', 'course-effectiveness');
      const course = (title: string) => byName(p.rows, title, 'course')[0]!;
      expect(course('Responsible AI Tool Usage')).toMatchObject({
        enrollments: 3,
        started: 2,
        completed: 2,
        completionRatePct: 66.7,
        averageAttempts: 1,
        firstAttemptPassRatePct: 100,
        averageBestScore: 85,
      });
      expect(course('Security Awareness')).toMatchObject({ enrollments: 3, completed: 1, averageAttempts: 2, firstAttemptPassRatePct: 0, averageBestScore: 85 });
      expect(course('Sales Objection Terms')).toMatchObject({ enrollments: 1, averageAttempts: null, firstAttemptPassRatePct: null });
      const week = await preview('lnd', 'course-effectiveness', { from: WEEK.from, to: WEEK.to });
      expect(byName(week.rows, 'Responsible AI Tool Usage', 'course')[0]).toMatchObject({ enrollments: 1, completed: 0 });
    });
  });

  describe('certificate register', () => {
    it('matches the Certificates page for the same viewer and status', async () => {
      for (const who of ['lnd', 'manager.eng']) {
        const page = (await http().get('/api/v1/certificates').set(as(who)).expect(200)).body as CertificateListResponse;
        const report = await preview(who, 'certificate-register');
        expect(report.total).toBe(page.total);
        expect(report.rows.map((r) => r.verifyUrl)).toEqual(page.items.map((c) => `http://localhost:5173${c.verifyPath}`));
      }
      const revoked = await preview('lnd', 'certificate-register', { status: 'REVOKED' });
      expect(revoked.rows).toEqual([expect.objectContaining({ employee: 'PRIYA MEHRA DESAI', status: 'Revoked', revokedOn: '2026-12-07' })]);
    });

    it('finds certificates expiring within the chosen number of days', async () => {
      // Liam's Security Awareness certificate (12 months) expires 2027-12-04.
      const days = Math.ceil((Date.parse('2027-12-05T00:00:00Z') - clock.ms()) / 86_400_000);
      expect((await preview('lnd', 'certificate-register', { status: 'EXPIRING', expiringWithinDays: '30' })).total).toBe(0);
      if (days <= 365) {
        const soon = await preview('lnd', 'certificate-register', { status: 'EXPIRING', expiringWithinDays: String(days) });
        expect(soon.rows.map((r) => r.employee)).toEqual(['LIAM OCONNOR']);
      }
    });
  });

  describe('exports', () => {
    it('streams a CSV with a BOM, a header and every row, and audits it without row data', async () => {
      const res = await http().get('/api/v1/reports/bench-utilization/export').query({ ...WEEK, format: 'csv' }).set(as('manager.eng')).expect(200);
      expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(res.headers['content-disposition']).toBe('attachment; filename="bench-utilization-2026-12-14-to-2026-12-18.csv"');
      const text = res.text;
      expect(text.charCodeAt(0)).toBe(0xfeff);
      const lines = text.slice(1).trimEnd().split('\r\n');
      expect(lines[0]).toBe(
        'Employee,Tech stack,Manager,Resource model,Working hours,Project hours,Bench hours available,Training hours scheduled,Training hours completed,Bench hours unused,Utilization %,Nothing assigned',
      );
      expect(lines).toHaveLength(1 + 6); // Ravi, Priya, Tomas, Kiran, Omar, Nina
      expect(lines).toContain('OMAR FARUK,Engineering,MARCUS REID,Bench,40,0,40,20,8,20,50,No');

      const audit = await db
        .selectFrom('audit_logs')
        .selectAll()
        .where('action', '=', 'report.export')
        .where('actor_id', '=', users.mgrEng!)
        .orderBy('id', 'desc')
        .executeTakeFirstOrThrow();
      expect(audit).toMatchObject({ resource_type: 'report', resource_id: 'bench-utilization' });
      expect(audit.details).toEqual({
        report: 'bench-utilization',
        title: 'Bench utilization',
        format: 'csv',
        filters: { from: '2026-12-14', to: '2026-12-18', onlyUnassigned: false },
        rowCount: 6,
      });
      expect(JSON.stringify(audit.details)).not.toContain('OMAR');
    });

    it('does not audit previews', async () => {
      const before = await db.selectFrom('audit_logs').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
      await preview('lnd', 'employee-progress');
      const after = await db.selectFrom('audit_logs').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
      expect(Number(after.n)).toBe(Number(before.n));
    });

    it('writes an Excel file with a Summary sheet and a data sheet', async () => {
      const res = await http()
        .get('/api/v1/reports/employee-progress/export')
        .query({ format: 'xlsx', status: 'OVERDUE' })
        .set(as('lnd'))
        .buffer(true)
        .parse(binary)
        .expect(200);
      expect(res.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      expect(res.headers['content-disposition']).toMatch(/^attachment; filename="employee-progress-as-of-\d{4}-\d{2}-\d{2}\.xlsx"$/);
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(res.body as ArrayBuffer);
      expect(book.worksheets.map((w) => w.name)).toEqual(['Summary', 'Employee progress']);
      const summary = book.getWorksheet('Summary')!;
      const pairs = new Map<string, unknown>();
      summary.eachRow((r) => pairs.set(String(r.getCell(1).value ?? ''), r.getCell(2).value));
      expect(pairs.get('Report')).toBe('Employee progress');
      expect(pairs.get('Status')).toBe('Overdue');
      const data = book.getWorksheet('Employee progress')!;
      expect(pairs.get('Rows')).toBe(data.rowCount - 1);
      expect(data.getRow(1).getCell(1).value).toBe('Employee');
    });

    it('guards text cells against spreadsheet formulas', async () => {
      await db.updateTable('bundles').set({ title: '=HYPERLINK("http://bad.example","Click")' }).where('tenant_id', '=', tenantId).where('title', 'like', 'AI-TOOL-USAGE%').execute();
      const res = await http().get('/api/v1/reports/employee-progress/export').query({ format: 'csv' }).set(as('lnd')).expect(200);
      expect(res.text).toContain(`"'=HYPERLINK(""http://bad.example"",""Click"")"`);
      expect(res.text).not.toMatch(/(^|,)=HYPERLINK/m);
      await db.updateTable('bundles').set({ title: 'AI-TOOL-USAGE · AI Tools at Work' }).where('tenant_id', '=', tenantId).where('title', 'like', '=HYPERLINK%').execute();
    });

    it('exports the Weekly Matrix current view with the same filters', async () => {
      const res = await http()
        .get('/api/v1/reports/weekly-matrix/export')
        .query({ format: 'csv', weekStart: '2026-12-16', stack: 'Engineering' })
        .set(as('manager.eng'))
        .expect(200);
      expect(res.headers['content-disposition']).toBe('attachment; filename="weekly-matrix-2026-12-14-to-2026-12-18.csv"');
      const lines = res.text.slice(1).trimEnd().split('\r\n');
      expect(lines[0]).toContain('Mon, Dec 14');
      expect(lines).toHaveLength(1 + 4); // Ravi, Kiran, Omar, Nina
      const ravi = lines.find((l) => l.startsWith('RAVI KUMAR SHAH'))!;
      expect(ravi).toContain('Bluefin Analytics (Project) 4h; Northwind Portal (Project) 4h');
      expect(ravi).toContain('Deployed: 24h · Bench: 16h');
      const audit = await db.selectFrom('audit_logs').select('details').where('action', '=', 'report.export').orderBy('id', 'desc').executeTakeFirstOrThrow();
      expect(audit.details).toMatchObject({ report: 'weekly-matrix', filters: { weekStart: '2026-12-16', stack: 'Engineering', status: 'ALL' }, rowCount: 4 });
    });

    it(`refuses an export over ${EXPORT_ROW_LIMIT.toLocaleString('en-US')} rows with a clear message`, async () => {
      await db.connection().execute(async (conn) => {
        await sql`SET SESSION cte_max_recursion_depth = 100000`.execute(conn);
        await sql`
          INSERT INTO audit_logs (tenant_id, action, resource_type, details)
          WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${EXPORT_ROW_LIMIT + 1})
          SELECT ${tenantId}, 'bulk.test', 'bulk_test', NULL FROM n`.execute(conn);
      });
      try {
        const res = await http().get('/api/v1/reports/audit-log/export').query({ format: 'csv', resourceType: 'bulk_test' }).set(as('auditor')).expect(422);
        expect(res.body.error).toMatchObject({ code: 'EXPORT_TOO_LARGE', details: { rows: EXPORT_ROW_LIMIT + 1, limit: EXPORT_ROW_LIMIT } });
        expect(res.body.error.message).toBe('This export has 50,001 rows. One file can hold at most 50,000. Narrow the dates or filters and try again.');
        // The preview still works and shows the total.
        expect((await preview('auditor', 'audit-log', { resourceType: 'bulk_test' })).total).toBe(EXPORT_ROW_LIMIT + 1);
        // A refused export is not audited as an export.
        const refused = await db.selectFrom('audit_logs').select('id').where('action', '=', 'report.export').where('resource_id', '=', 'audit-log').execute();
        expect(refused).toHaveLength(0);
      } finally {
        await db.deleteFrom('audit_logs').where('resource_type', '=', 'bulk_test').execute();
      }
    });

    it('streams a large audit log export', async () => {
      const res = await http().get('/api/v1/reports/audit-log/export').query({ format: 'csv' }).set(as('auditor')).expect(200);
      const lines = res.text.slice(1).trimEnd().split('\r\n');
      const count = await db.selectFrom('audit_logs').select((eb) => eb.fn.countAll<number>().as('n')).where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
      // Every entry before this export, newest first (the export's own audit entry is written before streaming).
      expect(lines.length - 1).toBe(Number(count.n));
      expect(lines[1]).toContain('report.export');
    });
  });
});
