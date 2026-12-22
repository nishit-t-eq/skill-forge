import type { NestExpressApplication } from '@nestjs/platform-express';
import { PDF_ROW_LIMIT, type ReportPreview, type ReportRow } from '@skillforge/shared';
import ExcelJS from 'exceljs';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { pdfPageCount } from '../modules/reports/pdf-writer';
import { seedIntegrityDemo } from '../seed/demo-integrity';
import { bootApp, login, resetDatabase } from './helpers';

/** Collects a binary response body (PDF and Excel files). */
function binary(res: request.Response, cb: (err: Error | null, body: Buffer) => void) {
  const parts: Buffer[] = [];
  res.on('data', (c: Buffer) => parts.push(c));
  res.on('end', () => cb(null, Buffer.concat(parts)));
}

/** Pages in a pdfkit file: the page tree's count, and the page objects themselves. */
function pdfPages(pdf: Buffer): { count: number; objects: number } {
  const text = pdf.toString('latin1');
  return { count: Number(/\/Type \/Pages[\s\S]*?\/Count (\d+)/.exec(text)?.[1] ?? 0), objects: (text.match(/\/Type \/Page[^s]/g) ?? []).length };
}

const RANGE = { from: '2026-12-07', to: '2026-12-18' };

describe('integrity review, activity and PDF reports (ADR-028)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  let courseId: string;
  let attempts: Record<string, string>;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const seeded = await resetDatabase();
    ({ db, users, tenantId } = seeded);
    ({ courseId, attempts } = await seedIntegrityDemo(db, seeded));
    app = await bootApp();
    for (const who of ['lnd', 'auditor', 'manager.eng', 'manager.sales', 'omar']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const preview = async (who: string, report: string, query: Record<string, string> = {}) =>
    (await http().get(`/api/v1/reports/${report}`).query(query).set(as(who)).expect(200)).body as ReportPreview;
  const person = (rows: ReportRow[], name: string) => rows.find((r) => r.person === name)!;

  describe('integrity review', () => {
    it('lists flagged and voided attempts with reasons, outcome and time to decision', async () => {
      const p = await preview('lnd', 'integrity-review', RANGE);
      // Ravi's clean attempt is not listed.
      expect(p.rows.map((r) => r.person)).toEqual(['PRIYA MEHRA DESAI', 'LIAM OCONNOR', 'KIRAN JOSHI', 'TOMAS LINDQVIST']);
      expect(person(p.rows, 'PRIYA MEHRA DESAI')).toMatchObject({
        course: 'Data Protection Exam',
        attemptNumber: 1,
        submitted: '2026-12-11T14:15:00.000Z',
        verdict: 'Review',
        integrityScore: 60,
        reasons: 'Left full screen (2×)',
        outcome: 'Waiting for a decision',
        decidedBy: null,
        workingDaysToDecision: null,
        givenBack: 'No',
      });
      expect(person(p.rows, 'LIAM OCONNOR')).toMatchObject({
        verdict: 'Review',
        integrityScore: 65,
        reasons: 'Time away from the exam (110 s); Tried to copy or cut (1×)',
        outcome: 'Approved pass',
        decidedBy: 'DANIELA CRUZ',
        decidedAs: 'Manager',
        decided: '2026-12-15T09:10:00.000Z',
        workingDaysToDecision: 1,
      });
      expect(person(p.rows, 'KIRAN JOSHI')).toMatchObject({ verdict: 'Invalid', integrityScore: 40, reasons: 'Opened in a second tab or window (1×)', outcome: 'Waiting for a decision' });
      expect(person(p.rows, 'TOMAS LINDQVIST')).toMatchObject({ verdict: 'Review', integrityScore: 65, reasons: 'Tried to paste (1×); Left the exam window (3×)' });
      expect(p.help[0]).toBe('By verdict: Review 3, Invalid 1. By outcome: Waiting for a decision 3, Approved pass 1.');
    });

    it('takes the latest decision over a note, and counts working days to the first decision', async () => {
      // An L&D override after a note: voided and given back on Friday, after Marcus confirmed the fail on Thursday.
      const first = { id: '00000000-0000-4000-8000-0000000000a1', created_at: new Date('2026-12-17T12:00:00Z') };
      const note = { id: '00000000-0000-4000-8000-0000000000a2', created_at: new Date('2026-12-18T08:00:00Z') };
      const override = { id: '00000000-0000-4000-8000-0000000000a3', created_at: new Date('2026-12-18T09:00:00Z') };
      const base = { tenant_id: tenantId, attempt_id: attempts.priya!, status_before: 'NEEDS_REVIEW', note: 'Checked the timeline with the person.' };
      await db
        .insertInto('review_decisions')
        .values([
          { ...base, ...first, action: 'CONFIRM_FAIL', decided_by: users.mgrEng!, decided_as: 'MANAGER', status_after: 'FAILED', previous_decision_id: null },
          { ...base, ...note, action: 'NOTE', decided_by: users.lnd!, decided_as: 'LND', status_after: 'FAILED', previous_decision_id: null },
          { ...base, ...override, action: 'VOID', decided_by: users.lnd!, decided_as: 'LND', status_after: 'VOIDED', previous_decision_id: first.id },
        ])
        .execute();
      await db.updateTable('attempts').set({ attempt_given_back: 1 }).where('id', '=', attempts.priya!).execute();
      try {
        const p = await preview('lnd', 'integrity-review', RANGE);
        // Submitted Friday Dec 11; first decision Thursday Dec 17: Mon to Thu = 4 working days.
        expect(person(p.rows, 'PRIYA MEHRA DESAI')).toMatchObject({ outcome: 'Voided', decidedBy: 'HELENA BROOKS', decidedAs: 'L&D', workingDaysToDecision: 4, givenBack: 'Yes' });
        const voided = await preview('lnd', 'integrity-review', { ...RANGE, outcome: 'VOID' });
        expect(voided.rows.map((r) => r.person)).toEqual(['PRIYA MEHRA DESAI']);
      } finally {
        await db.deleteFrom('review_decisions').where('id', 'in', [override.id, note.id]).execute();
        await db.deleteFrom('review_decisions').where('id', '=', first.id).execute();
        await db.updateTable('attempts').set({ attempt_given_back: 0 }).where('id', '=', attempts.priya!).execute();
      }
    });

    it('filters by verdict, course and dates', async () => {
      expect((await preview('lnd', 'integrity-review', { ...RANGE, verdict: 'INVALID' })).rows.map((r) => r.person)).toEqual(['KIRAN JOSHI']);
      expect((await preview('lnd', 'integrity-review', { ...RANGE, courseId })).total).toBe(4);
      expect((await preview('lnd', 'integrity-review', { from: '2026-12-15', to: '2026-12-16' })).rows.map((r) => r.person)).toEqual(['KIRAN JOSHI']);
      await http().get('/api/v1/reports/integrity-review').query({ from: '2026-12-18' }).set(as('lnd')).expect(400);
    });

    it('keeps to the viewer’s scope and never shows the viewer’s own attempts', async () => {
      expect((await preview('manager.eng', 'integrity-review', RANGE)).rows.map((r) => r.person)).toEqual(['PRIYA MEHRA DESAI', 'KIRAN JOSHI', 'TOMAS LINDQVIST']);
      expect((await preview('manager.sales', 'integrity-review', RANGE)).rows.map((r) => r.person)).toEqual(['LIAM OCONNOR']);
      // Kiran's attempt, moved to Marcus himself: tenant-wide viewers see it, Marcus does not.
      const { assignment_id } = await db.selectFrom('enrollments as e').innerJoin('attempts as t', 't.enrollment_id', 'e.id').select('e.assignment_id').where('t.id', '=', attempts.kiran!).executeTakeFirstOrThrow();
      await db.updateTable('assignments').set({ assignee_id: users.mgrEng! }).where('id', '=', assignment_id).execute();
      try {
        expect((await preview('manager.eng', 'integrity-review', RANGE)).rows.map((r) => r.person)).not.toContain('MARCUS REID');
        expect((await preview('lnd', 'integrity-review', RANGE)).rows.map((r) => r.person)).toContain('MARCUS REID');
      } finally {
        await db.updateTable('assignments').set({ assignee_id: users.kiran! }).where('id', '=', assignment_id).execute();
      }
      await http().get('/api/v1/reports/integrity-review').query(RANGE).set(as('omar')).expect(403);
    });

    it('shows read-only viewers (Auditors) decided items only, as the review queue does', async () => {
      const p = await preview('auditor', 'integrity-review', RANGE);
      expect(p.rows.map((r) => r.person)).not.toContain('PRIYA MEHRA DESAI');
      expect(p.rows.every((r) => r.outcome !== 'Waiting for a decision')).toBe(true);
      expect(p.help.join(' ')).toContain('not shown to read-only viewers');
      expect((await preview('lnd', 'integrity-review', RANGE)).rows.map((r) => r.person)).toContain('PRIYA MEHRA DESAI');
    });
  });

  describe('activity over time', () => {
    it('counts learners, attempts, completions, passes, certificates and time per day', async () => {
      const p = await preview('lnd', 'activity', { from: '2026-12-14', to: '2026-12-18', groupBy: 'day', courseId });
      expect(p.columns[0]).toMatchObject({ key: 'period', label: 'Day' });
      expect(p.rows).toEqual([
        { period: '2026-12-14', from: '2026-12-14', to: '2026-12-14', activeLearners: 1, attemptsStarted: 1, completions: 0, passes: 1, certificates: 0, timeSpentHours: 0.25 },
        { period: '2026-12-15', from: '2026-12-15', to: '2026-12-15', activeLearners: 1, attemptsStarted: 1, completions: 2, passes: 1, certificates: 2, timeSpentHours: 0.25 },
        { period: '2026-12-16', from: '2026-12-16', to: '2026-12-16', activeLearners: 1, attemptsStarted: 1, completions: 0, passes: 0, certificates: 0, timeSpentHours: 0.25 },
        { period: '2026-12-17', from: '2026-12-17', to: '2026-12-17', activeLearners: 1, attemptsStarted: 1, completions: 0, passes: 0, certificates: 0, timeSpentHours: 0.25 },
        { period: '2026-12-18', from: '2026-12-18', to: '2026-12-18', activeLearners: 0, attemptsStarted: 0, completions: 0, passes: 0, certificates: 0, timeSpentHours: null },
      ]);
      expect(p.help[0]).toBe('Whole range: 4 active learners, 4 attempts started, 2 completions, 2 passes, 2 certificates, 1 hours measured.');
    });

    it('groups by week and month, and counts a person once per period', async () => {
      const weeks = await preview('lnd', 'activity', { from: '2026-12-07', to: '2026-12-20', groupBy: 'week', courseId });
      expect(weeks.rows).toEqual([
        expect.objectContaining({ period: 'Week of 2026-12-07', activeLearners: 1, attemptsStarted: 1, timeSpentHours: 0.25 }),
        expect.objectContaining({ period: 'Week of 2026-12-14', activeLearners: 4, attemptsStarted: 4, completions: 2, passes: 2, certificates: 2, timeSpentHours: 1 }),
      ]);
      const month = await preview('lnd', 'activity', { from: '2026-12-01', to: '2026-12-31', groupBy: 'month', courseId });
      expect(month.rows).toEqual([expect.objectContaining({ period: 'December 2026', activeLearners: 5, attemptsStarted: 5, timeSpentHours: 1.25 })]);
      // An answer saved on another day makes the person active that day too.
      await sql`INSERT INTO attempt_events (attempt_id, sequence_no, event_type, occurred_at, payload, prev_hash, event_hash)
        VALUES (${attempts.tomas!}, 999, 'answer.saved', '2026-12-18 09:00:00.000', NULL, NULL, ${'f'.repeat(64)})`.execute(db);
      try {
        const days = await preview('lnd', 'activity', { from: '2026-12-17', to: '2026-12-18', groupBy: 'day', courseId });
        expect(days.rows.map((r) => r.activeLearners)).toEqual([1, 1]);
        expect(days.rows.map((r) => r.attemptsStarted)).toEqual([1, 0]);
      } finally {
        await db.deleteFrom('attempt_events').where('attempt_id', '=', attempts.tomas!).where('sequence_no', '=', 999).execute();
      }
    });

    it('keeps to the viewer’s scope and the date range limit', async () => {
      const eng = await preview('manager.eng', 'activity', { from: '2026-12-14', to: '2026-12-18', groupBy: 'week', courseId });
      // Liam is in Sales: not counted for Marcus.
      expect(eng.rows[0]).toMatchObject({ activeLearners: 3, attemptsStarted: 3, passes: 1, certificates: 1 });
      await http().get('/api/v1/reports/activity').query({ from: '2026-01-01', to: '2027-03-01' }).set(as('lnd')).expect(400);
    });
  });

  describe('course effectiveness: time and integrity', () => {
    it('adds average time spent and the integrity flag rate', async () => {
      const p = await preview('lnd', 'course-effectiveness', { courseId });
      // Five proctored attempts of 15 minutes; four flagged or voided.
      expect(p.rows).toEqual([expect.objectContaining({ course: 'Data Protection Exam', enrollments: 5, averageTimeSpentHours: 0.25, integrityFlagRatePct: 80 })]);
      const flashcards = (await preview('lnd', 'course-effectiveness')).rows.find((r) => r.course === 'Sales Objection Terms')!;
      expect(flashcards).toMatchObject({ averageTimeSpentHours: null, integrityFlagRatePct: null });
    });
  });

  describe('downloads', () => {
    it('downloads both new reports as CSV and Excel', async () => {
      const csv = await http().get('/api/v1/reports/integrity-review/export').query({ ...RANGE, format: 'csv' }).set(as('lnd')).expect(200);
      expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
      const lines = csv.text.slice(1).trimEnd().split('\r\n');
      expect(lines[0]).toBe(
        'Person,Course,Attempt,Handed in (UTC),Verdict,Integrity score,Main reasons,Outcome,Decided by,Decided as,Decided (UTC),Working days to decision,Given back',
      );
      expect(lines).toContain('LIAM OCONNOR,Data Protection Exam,1,2026-12-14 15:15:00,Review,65,Time away from the exam (110 s); Tried to copy or cut (1×),Approved pass,DANIELA CRUZ,Manager,2026-12-15 09:10:00,1,No');

      const xlsx = await http()
        .get('/api/v1/reports/activity/export')
        .query({ from: '2026-12-14', to: '2026-12-18', groupBy: 'day', format: 'xlsx' })
        .set(as('lnd'))
        .buffer(true)
        .parse(binary)
        .expect(200);
      expect(xlsx.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      expect(xlsx.headers['content-disposition']).toBe('attachment; filename="activity-2026-12-14-to-2026-12-18.xlsx"');
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(xlsx.body as ArrayBuffer);
      expect(book.worksheets.map((w) => w.name)).toEqual(['Summary', 'Activity over time']);
      expect(book.getWorksheet('Activity over time')!.rowCount).toBe(1 + 5);
    });

    it('downloads a PDF with the right content type, and audits it as pdf', async () => {
      const res = await http().get('/api/v1/reports/integrity-review/export').query({ ...RANGE, format: 'pdf' }).set(as('manager.eng')).buffer(true).parse(binary).expect(200);
      expect(res.headers['content-type']).toBe('application/pdf');
      expect(res.headers['content-disposition']).toBe('attachment; filename="integrity-review-2026-12-07-to-2026-12-18.pdf"');
      const pdf = res.body as Buffer;
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(pdf.subarray(-6).toString('latin1')).toContain('%%EOF');
      expect(pdfPages(pdf)).toEqual({ count: 1, objects: 1 });
      const audit = await db.selectFrom('audit_logs').select(['resource_id', 'details']).where('action', '=', 'report.export').where('actor_id', '=', users.mgrEng!).orderBy('id', 'desc').executeTakeFirstOrThrow();
      expect(audit.resource_id).toBe('integrity-review');
      expect(audit.details).toMatchObject({ report: 'integrity-review', format: 'pdf', rowCount: 3, filters: { from: RANGE.from, to: RANGE.to } });
    });

    it('draws every report as a PDF', async () => {
      const cases: [string, Record<string, string>][] = [
        ['employee-progress', {}],
        ['bench-utilization', { from: '2026-12-14', to: '2026-12-18' }],
        ['course-effectiveness', {}],
        ['certificate-register', {}],
        ['audit-log', {}],
        ['activity', { from: '2026-12-01', to: '2026-12-31', groupBy: 'day' }],
        ['weekly-matrix', { weekStart: '2026-12-14' }],
      ];
      for (const [report, query] of cases) {
        const res = await http().get(`/api/v1/reports/${report}/export`).query({ ...query, format: 'pdf' }).set(as('lnd')).buffer(true).parse(binary);
        expect(res.status, report).toBe(200);
        expect((res.body as Buffer).subarray(0, 5).toString('latin1'), report).toBe('%PDF-');
      }
    });

    it('repeats the table over several pages', async () => {
      await sql`
        INSERT INTO audit_logs (tenant_id, action, resource_type, details)
        WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
        SELECT ${tenantId}, 'bulk.test', 'bulk_pdf', NULL FROM n`.execute(db);
      try {
        const res = await http().get('/api/v1/reports/audit-log/export').query({ format: 'pdf', resourceType: 'bulk_pdf' }).set(as('auditor')).buffer(true).parse(binary).expect(200);
        // Six columns: portrait, 22 rows on the first page and 26 on the others.
        expect(pdfPageCount(100, false)).toBe(4);
        expect(pdfPages(res.body as Buffer)).toEqual({ count: 4, objects: 4 });
      } finally {
        await db.deleteFrom('audit_logs').where('resource_type', '=', 'bulk_pdf').execute();
      }
    });

    it(`refuses a PDF over ${PDF_ROW_LIMIT.toLocaleString('en-US')} rows, but not the CSV`, async () => {
      await db.connection().execute(async (conn) => {
        await sql`SET SESSION cte_max_recursion_depth = 10000`.execute(conn);
        await sql`
          INSERT INTO audit_logs (tenant_id, action, resource_type, details)
          WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${PDF_ROW_LIMIT + 1})
          SELECT ${tenantId}, 'bulk.test', 'bulk_limit', NULL FROM n`.execute(conn);
      });
      const exports = async () => (await db.selectFrom('audit_logs').select('id').where('action', '=', 'report.export').execute()).length;
      const before = await exports();
      try {
        const res = await http().get('/api/v1/reports/audit-log/export').query({ format: 'pdf', resourceType: 'bulk_limit' }).set(as('auditor')).expect(422);
        expect(res.body.error).toMatchObject({ code: 'EXPORT_TOO_LARGE', details: { rows: PDF_ROW_LIMIT + 1, limit: PDF_ROW_LIMIT, format: 'pdf' } });
        expect(res.body.error.message).toBe('This report has 5,001 rows. A PDF can hold at most 5,000. Download CSV or Excel instead, or narrow the dates or filters.');
        // A refused download is not audited as one.
        expect(await exports()).toBe(before);
        await http().get('/api/v1/reports/audit-log/export').query({ format: 'csv', resourceType: 'bulk_limit' }).set(as('auditor')).expect(200);
      } finally {
        await db.deleteFrom('audit_logs').where('resource_type', '=', 'bulk_limit').execute();
      }
    });
  });
});
