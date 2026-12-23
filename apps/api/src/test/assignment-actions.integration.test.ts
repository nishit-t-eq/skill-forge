import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AssignmentActionResult, AssignmentFilterOptions, AssignmentListItem, AssignmentListResponse, BundleSummary } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { bootApp, fillWithProjects, login, resetDatabase } from './helpers';

/** The Assignments page (ADR-030 item 3): list, cancel, change dates or hours, reassign, mark complete. */
describe('assignment actions', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  const tokens: Record<string, string> = {};
  let bundles: BundleSummary[];
  const TODAY = '2026-12-16';

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng', 'manager.sales', 'ravi', 'nina']) tokens[who] = (await login(app, who)).token;
    bundles = (await http().get('/api/v1/bundles').set('authorization', `Bearer ${tokens.lnd}`).expect(200)).body;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const bundle = (key: string) => bundles.find((b) => b.title.startsWith(key))!;
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const assign = async (who: string, assignee: string, over: Record<string, unknown> = {}): Promise<string> => {
    const res = await http()
      .post('/api/v1/assignments')
      .set(as(who))
      .send({ assigneeIds: [users[assignee]], bundleId: bundle('ENG-ONBOARD-01').id, reason: 'SKILL_GAP', startDate: TODAY, dueDate: '2027-01-29', hoursPerDay: 1, ...over })
      .expect(201);
    return res.body.assignmentIds[0];
  };
  const list = async (who: string, query: Record<string, string> = {}) =>
    (await http().get('/api/v1/assignments').query(query).set(as(who)).expect(200)).body as AssignmentListResponse;
  const act = (who: string, id: string, action: string, body: Record<string, unknown>) => http().post(`/api/v1/assignments/${id}/${action}`).set(as(who)).send(body);
  const blocksOf = (assignmentId: string) =>
    db.selectFrom('learning_schedule_blocks').select(['schedule_date', 'planned_hours', 'course_id', 'status']).where('assignment_id', '=', assignmentId).orderBy('schedule_date').execute();
  const auditsOf = (id: string, action: string) => db.selectFrom('audit_logs').selectAll().where('resource_id', '=', id).where('action', '=', action).execute();
  const details = (row: { details: unknown }) => (typeof row.details === 'string' ? JSON.parse(row.details) : row.details) as Record<string, unknown>;
  const sumHours = (rows: { planned_hours: unknown }[]) => Math.round(rows.reduce((s, b) => s + Number(b.planned_hours), 0) * 100) / 100;

  describe('list', () => {
    it('shows a manager their own team only, with progress and allowed actions', async () => {
      const mine = await list('manager.eng', { pageSize: '100' });
      const people = new Set(mine.items.map((i) => i.person.id));
      expect(people.has(users.omar!)).toBe(true);
      expect(people.has(users.sofia!)).toBe(false);
      const omar = mine.items.find((i) => i.person.id === users.omar && i.status === 'ACTIVE')!;
      expect(omar).toMatchObject({ bundle: { title: expect.stringContaining('ENG-ONBOARD-01') }, manager: { id: users.mgrEng }, can: { cancel: true, change: true, reassign: true, complete: false } });
      expect(omar.progress.courses).toBe(3);
      const sales = await list('manager.sales', { pageSize: '100' });
      expect(sales.items.every((i) => [users.sofia, users.liam, users.mgrSales].includes(i.person.id))).toBe(true);
    });

    it('lets Auditors read everything without actions, and refuses employees', async () => {
      const all = await list('auditor', { pageSize: '100' });
      expect(new Set(all.items.map((i) => i.person.id)).has(users.sofia!)).toBe(true);
      expect(all.items.every((i) => !i.can.cancel && !i.can.change && !i.can.reassign && !i.can.complete)).toBe(true);
      await http().get('/api/v1/assignments').set(as('ravi')).expect(403);
    });

    it('filters in the database and pages', async () => {
      const overdue = await list('lnd', { status: 'OVERDUE' });
      expect(overdue.items.length).toBeGreaterThan(0);
      expect(overdue.items.every((i) => i.overdue && i.status === 'ACTIVE' && i.dueDate! < TODAY)).toBe(true);
      expect(overdue.items.some((i) => i.person.id === users.nina)).toBe(true);

      const byBundle = await list('lnd', { bundleId: bundle('SALES-CERT-01').id });
      expect(byBundle.items.length).toBeGreaterThan(0);
      expect(byBundle.items.every((i) => i.bundle.id === bundle('SALES-CERT-01').id)).toBe(true);

      const security = bundle('SECURITY-MANDATORY').courses.find((c) => c.title === 'Security Awareness')!;
      const byCourse = await list('lnd', { courseId: security.id, pageSize: '100' });
      expect(byCourse.items.every((i) => ['SECURITY-MANDATORY', 'ENG-ONBOARD-01'].some((k) => i.bundle.title.startsWith(k)))).toBe(true);

      const byName = await list('lnd', { q: 'SOFIA' });
      expect(byName.items.every((i) => i.person.fullName === 'SOFIA ROSSI')).toBe(true);
      const byManager = await list('lnd', { managerId: users.mgrSales!, pageSize: '100' });
      expect(byManager.items.length).toBeGreaterThan(0);
      expect(byManager.items.every((i) => i.manager?.id === users.mgrSales)).toBe(true);
      const due = await list('lnd', { dueFrom: '2026-12-18', dueTo: '2026-12-18' });
      expect(due.items.every((i) => i.dueDate === '2026-12-18')).toBe(true);

      const page1 = await list('lnd', { pageSize: '2' });
      expect(page1.items).toHaveLength(2);
      expect(page1.pageCount).toBe(Math.ceil(page1.total / 2));
      const page2 = await list('lnd', { pageSize: '2', page: '2' });
      expect(page2.items.map((i) => i.id)).not.toContain(page1.items[0]!.id);

      await http().get('/api/v1/assignments?status=NOPE').set(as('lnd')).expect(400);
      await http().get('/api/v1/assignments?dueFrom=2026-12-20&dueTo=2026-12-01').set(as('lnd')).expect(400);
    });

    it('gives filter options in scope', async () => {
      const opts = (await http().get('/api/v1/assignments/filter-options').set(as('manager.eng')).expect(200)).body as AssignmentFilterOptions;
      expect(opts.people.map((p) => p.id)).toContain(users.nina);
      expect(opts.people.map((p) => p.id)).not.toContain(users.sofia);
      expect(opts.bundles.length).toBe(4);
      expect(opts.courses.length).toBeGreaterThan(0);
    });
  });

  describe('cancel', () => {
    it('needs a reason, removes future planned blocks, closes unfinished courses and audits', async () => {
      const id = await assign('manager.eng', 'nina', { startDate: '2026-12-14' });
      const before = await blocksOf(id);
      const past = before.filter((b) => b.schedule_date < TODAY);
      expect(before.some((b) => b.schedule_date >= TODAY)).toBe(true);

      expect((await act('manager.eng', id, 'cancel', {}).expect(400)).body.error.code).toBe('VALIDATION_FAILED');
      await act('manager.eng', id, 'cancel', { reason: 'x' }).expect(400);
      // Another team's manager: not found.
      await act('manager.sales', id, 'cancel', { reason: 'Wrong person' }).expect(404);
      // Auditors read only.
      await act('auditor', id, 'cancel', { reason: 'Wrong person' }).expect(403);

      const res = (await act('manager.eng', id, 'cancel', { reason: 'Assigned by mistake' }).expect(200)).body as AssignmentActionResult;
      expect(res.assignment).toMatchObject({ status: 'CANCELLED', cancelled: { reason: 'Assigned by mistake', by: { id: users.mgrEng } }, can: { cancel: false } });
      const after = await blocksOf(id);
      expect(after.every((b) => b.schedule_date < TODAY)).toBe(true);
      expect(after).toHaveLength(past.length);
      const enrollments = await db.selectFrom('enrollments').select('status').where('assignment_id', '=', id).execute();
      expect(enrollments.every((e) => e.status === 'EXPIRED')).toBe(true);

      const [audit] = await auditsOf(id, 'assignment.cancel');
      expect(audit!.actor_id).toBe(users.mgrEng);
      expect(details(audit!)).toMatchObject({ reason: 'Assigned by mistake', before: { status: 'ACTIVE' }, after: { status: 'CANCELLED' }, coursesClosed: 3 });
      const event = await db.selectFrom('domain_events').select('event_type').where('aggregate_id', '=', id).where('event_type', '=', 'assignment.cancelled').executeTakeFirst();
      expect(event).toBeDefined();

      // Gone from the learner's list; cannot be cancelled twice.
      const mine = (await http().get('/api/v1/me/assignments').set(as('nina')).expect(200)).body as { id: string }[];
      expect(mine.map((a) => a.id)).not.toContain(id);
      expect((await act('manager.eng', id, 'cancel', { reason: 'Again please' }).expect(409)).body.error.code).toBe('ASSIGNMENT_CLOSED');
    });

    it('refuses one’s own assignment and another company’s', async () => {
      const own = await assign('lnd', 'mgrEng');
      expect((await act('manager.eng', own, 'cancel', { reason: 'Not for me' }).expect(403)).body.error.message).toContain('your own');

      const otherTenant = newId();
      const foreign = newId();
      await db
        .insertInto('assignments')
        .values({ id: foreign, tenant_id: otherTenant, assignee_id: newId(), assigned_by_id: newId(), bundle_id: newId(), reason: 'BENCH', start_date: TODAY, due_date: null, end_date: null, scheduled_hours_per_day: 1 })
        .execute();
      await act('admin', foreign, 'cancel', { reason: 'Not ours' }).expect(404);
      await act('admin', foreign, 'complete', { note: 'Not ours' }).expect(404);
      const row = await db.selectFrom('assignments').select('status').where('id', '=', foreign).executeTakeFirstOrThrow();
      expect(row.status).toBe('ACTIVE');
    });
  });

  describe('change dates and hours', () => {
    it('re-plans the remaining hours with the scheduler when the hours per day change', async () => {
      const id = await assign('manager.eng', 'omar', { startDate: '2026-12-21', hoursPerDay: 1 });
      const before = await blocksOf(id);
      expect(sumHours(before)).toBe(6);
      const res = (await act('manager.eng', id, 'change', { hoursPerDay: 3 }).expect(200)).body as AssignmentActionResult;
      const after = await blocksOf(id);
      expect(sumHours(after)).toBe(6);
      expect(after.every((b) => Number(b.planned_hours) <= 3)).toBe(true);
      expect(new Set(after.map((b) => b.schedule_date)).size).toBeLessThan(new Set(before.map((b) => b.schedule_date)).size);
      expect(res.plan!.finishDate).toBe(after.at(-1)!.schedule_date);
      expect(res.assignment).toMatchObject({ hoursPerDay: 3, plannedFinish: res.plan!.finishDate });
      const [audit] = await auditsOf(id, 'assignment.change');
      expect(details(audit!)).toMatchObject({ before: { hoursPerDay: 1, plannedFinish: before.at(-1)!.schedule_date }, after: { hoursPerDay: 3 }, replanned: true });
    });

    it('moves the start of training not yet started, and changes the due date without re-planning', async () => {
      const id = await assign('manager.eng', 'omar', { startDate: '2027-01-04', hoursPerDay: 2, dueDate: '2027-02-26' });
      await act('manager.eng', id, 'change', { startDate: '2027-01-11' }).expect(200);
      const moved = await blocksOf(id);
      expect(moved[0]!.schedule_date >= '2027-01-11').toBe(true);
      expect(sumHours(moved)).toBe(6);

      const res = (await act('manager.eng', id, 'change', { dueDate: '2027-01-12' }).expect(200)).body as AssignmentActionResult;
      expect(res.assignment.dueDate).toBe('2027-01-12');
      expect(res.plan!.lateForDue).toBe(true);
      expect(await blocksOf(id)).toEqual(moved);

      await db.updateTable('enrollments').set({ status: 'IN_PROGRESS', progress_pct: 10 }).where('assignment_id', '=', id).execute();
      expect((await act('manager.eng', id, 'change', { startDate: '2027-01-18' }).expect(422)).body.error.code).toBe('ALREADY_STARTED');
    });

    it('validates dates and refuses when the hours do not fit, changing nothing', async () => {
      const id = await assign('manager.eng', 'kiran', { startDate: '2026-12-21', hoursPerDay: 1 });
      await act('manager.eng', id, 'change', {}).expect(400);
      expect((await act('manager.eng', id, 'change', { dueDate: '2026-12-01' }).expect(422)).body.error.code).toBe('DUE_DATE_IN_PAST');
      expect((await act('manager.eng', id, 'change', { startDate: '2026-12-01' }).expect(422)).body.error.code).toBe('START_IN_PAST');
      await act('manager.eng', id, 'change', { hoursPerDay: 0.25 }).expect(400);

      const before = await blocksOf(id);
      const unfill = await fillWithProjects(db, users.kiran!, '2026-12-14', 30);
      try {
        const res = await act('manager.eng', id, 'change', { hoursPerDay: 2 }).expect(422);
        expect(res.body.error.code).toBe('NOT_ENOUGH_BENCH_TIME');
        expect(res.body.error.message).toContain('Nothing was changed');
      } finally {
        await unfill();
      }
      expect(await blocksOf(id)).toEqual(before);
      const row = await db.selectFrom('assignments').select('scheduled_hours_per_day').where('id', '=', id).executeTakeFirstOrThrow();
      expect(Number(row.scheduled_hours_per_day)).toBe(1);
      expect(await auditsOf(id, 'assignment.change')).toHaveLength(0);
    });
  });

  describe('reassign', () => {
    it('creates a new assignment for the other person and cancels the old one with a link', async () => {
      const id = await assign('manager.eng', 'kiran', { startDate: '2026-12-28', hoursPerDay: 2 });
      expect((await act('manager.eng', id, 'reassign', { assigneeId: users.kiran, reason: 'Moving it' }).expect(422)).body.error.code).toBe('SAME_PERSON');
      await act('manager.eng', id, 'reassign', { assigneeId: users.sofia, reason: 'Moving it' }).expect(403);
      await act('manager.eng', id, 'reassign', { assigneeId: users.nina }).expect(400);

      const res = (await act('manager.eng', id, 'reassign', { assigneeId: users.nina, reason: 'Kiran moved to a project' }).expect(200)).body as AssignmentActionResult;
      const newId = res.newAssignmentId!;
      expect(res.assignment).toMatchObject({ status: 'CANCELLED', replacedBy: { id: newId, person: { id: users.nina } }, cancelled: { reason: 'Kiran moved to a project' } });
      const fresh = await db.selectFrom('assignments').selectAll().where('id', '=', newId).executeTakeFirstOrThrow();
      expect(fresh).toMatchObject({ assignee_id: users.nina, status: 'ACTIVE', bundle_id: bundle('ENG-ONBOARD-01').id, due_date: '2027-01-29', start_date: '2026-12-28', reason: 'SKILL_GAP' });
      expect(sumHours(await blocksOf(newId))).toBe(6);
      expect(await blocksOf(id)).toHaveLength(0);

      const listed = await list('manager.eng', { personId: users.nina! });
      const row = listed.items.find((i) => i.id === newId) as AssignmentListItem;
      expect(row.replaces).toMatchObject({ id, person: { id: users.kiran } });

      const [audit] = await auditsOf(id, 'assignment.reassign');
      expect(details(audit!)).toMatchObject({ before: { assigneeId: users.kiran }, after: { assigneeId: users.nina, assignmentId: newId } });
      const created = await db.selectFrom('domain_events').select('event_type').where('aggregate_id', '=', newId).execute();
      expect(created.map((e) => e.event_type)).toContain('assignment.created');
    });
  });

  describe('mark complete', () => {
    it('is for L&D only and needs a note', async () => {
      const id = await assign('manager.eng', 'ravi', { startDate: '2026-12-28', hoursPerDay: 2 });
      expect((await act('manager.eng', id, 'complete', { note: 'Done elsewhere' }).expect(403)).body.error.message).toContain('L&D');
      await act('lnd', id, 'complete', {}).expect(400);
    });

    it('passes open courses with source MANUAL, issues certificates only where the course does, and audits', async () => {
      const id = await assign('manager.eng', 'tomas', { startDate: '2027-01-04', hoursPerDay: 2, bundleId: bundle('ENG-ONBOARD-01').id });
      const res = (await act('lnd', id, 'complete', { note: 'Finished the same training at a partner' }).expect(200)).body as AssignmentActionResult;
      expect(res).toMatchObject({ completedCourses: 3, certificatesIssued: 2 });
      expect(res.assignment).toMatchObject({ status: 'COMPLETED', completedManually: { note: 'Finished the same training at a partner', by: { id: users.lnd } }, progress: { courses: 3, passed: 3 } });
      const enrollments = await db
        .selectFrom('enrollments as e')
        .innerJoin('courses as c', 'c.id', 'e.course_id')
        .leftJoin('certificates as cert', 'cert.enrollment_id', 'e.id')
        .select(['c.title', 'e.status', 'e.completion_source', 'cert.id as certId'])
        .where('e.assignment_id', '=', id)
        .execute();
      expect(enrollments.every((e) => e.status === 'PASSED' && e.completion_source === 'MANUAL')).toBe(true);
      expect(enrollments.find((e) => e.title === 'Git Fundamentals')!.certId).toBeNull();
      expect(enrollments.find((e) => e.title === 'Security Awareness')!.certId).not.toBeNull();
      expect(await blocksOf(id)).toHaveLength(0);

      const [audit] = await auditsOf(id, 'assignment.complete_manual');
      expect(audit!.actor_id).toBe(users.lnd);
      expect(details(audit!)).toMatchObject({ note: 'Finished the same training at a partner', before: { status: 'ACTIVE' }, after: { status: 'COMPLETED' }, certificatesIssued: 2 });
      expect(await auditsOf(id, 'assignment.completed')).toHaveLength(1);
      const events = await db.selectFrom('domain_events').select('event_type').where('aggregate_id', '=', id).execute();
      expect(events.map((e) => e.event_type)).toContain('assignment.completed');

      expect((await act('lnd', id, 'complete', { note: 'Again please' }).expect(409)).body.error.code).toBe('ASSIGNMENT_CLOSED');
    });

    it('shows a hand-marked completion on the certificate register, the public check and the reports (review L5)', async () => {
      const id = await assign('lnd', 'sofia', { startDate: '2027-01-04', hoursPerDay: 2, bundleId: bundle('ENG-ONBOARD-01').id });
      await act('lnd', id, 'complete', { note: 'Completed the same course with a partner' }).expect(200);
      const certs = await db
        .selectFrom('certificates as cert')
        .innerJoin('enrollments as e', 'e.id', 'cert.enrollment_id')
        .select(['cert.id', 'cert.credential_uuid'])
        .where('e.assignment_id', '=', id)
        .execute();
      expect(certs.length).toBeGreaterThan(0);
      const cert = certs[0]!;
      const manualIds = new Set(certs.map((c) => c.id));

      const register = (await http().get('/api/v1/certificates').query({ q: 'SOFIA', limit: '100' }).set(as('auditor')).expect(200)).body as {
        items: { id: string; completedByHand: boolean }[];
      };
      for (const c of register.items) expect(c.completedByHand).toBe(manualIds.has(c.id));
      expect(register.items.filter((c) => c.completedByHand)).toHaveLength(certs.length);
      const pub = (await http().get(`/api/v1/public/certificates/${cert.credential_uuid}`).expect(200)).body as { completedByHand: boolean };
      expect(pub.completedByHand).toBe(true);

      const reg = (await http().get('/api/v1/reports/certificate-register').query({ q: 'SOFIA' }).set(as('lnd')).expect(200)).body as {
        columns: { key: string }[];
        rows: Record<string, unknown>[];
      };
      expect(reg.columns.map((c) => c.key)).toContain('completedByHand');
      expect(reg.rows.filter((r) => r.completedByHand === 'Yes').length).toBeGreaterThanOrEqual(1);

      const progress = (await http().get('/api/v1/reports/employee-progress').query({ status: 'PASSED', dueFrom: '2027-01-29', dueTo: '2027-01-29', managerId: users.mgrSales! }).set(as('lnd')).expect(200)).body as {
        rows: { employee: string; completedByHand: string | null }[];
      };
      const sofiaRows = progress.rows.filter((r) => r.employee.startsWith('SOFIA'));
      expect(sofiaRows.some((r) => r.completedByHand === 'Yes')).toBe(true);

      const eff = (await http().get('/api/v1/reports/course-effectiveness').set(as('lnd')).expect(200)).body as {
        rows: { course: string; completed: number; completedByHand: number }[];
      };
      const security = eff.rows.find((r) => r.course === 'Security Awareness')!;
      expect(security.completedByHand).toBeGreaterThanOrEqual(1);
      expect(security.completedByHand).toBeLessThanOrEqual(security.completed);
    });
  });

  describe('names across scopes (review I1)', () => {
    it('names the other side of a reassignment only when that person is in the viewer’s scope', async () => {
      const id = await assign('lnd', 'kiran', { startDate: '2027-01-11', hoursPerDay: 1 });
      const res = (await act('lnd', id, 'reassign', { assigneeId: users.sofia, reason: 'Sofia needs it more' }).expect(200)).body as AssignmentActionResult;
      const newId = res.newAssignmentId!;

      // L&D sees everyone: both names.
      expect(res.assignment.replacedBy).toMatchObject({ id: newId, person: { id: users.sofia } });
      const all = await list('lnd', { personId: users.sofia! });
      expect(all.items.find((i) => i.id === newId)!.replaces).toMatchObject({ id, person: { id: users.kiran } });

      // Kiran's manager does not manage Sofia: "another person".
      const eng = await list('manager.eng', { personId: users.kiran!, status: 'CANCELLED' });
      expect(eng.items.find((i) => i.id === id)!.replacedBy).toEqual({ id: newId, person: null });
      // Sofia's manager does not manage Kiran.
      const sales = await list('manager.sales', { personId: users.sofia! });
      expect(sales.items.find((i) => i.id === newId)!.replaces).toEqual({ id, person: null });
    });
  });
});
