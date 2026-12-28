import type { NestExpressApplication } from '@nestjs/platform-express';
import type { BundleSummary, WeeklyMatrixResponse } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { bootApp, fillWithProjects, login, resetDatabase } from './helpers';

describe('assignments and resource sync', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tokens: Record<string, string>;
  let bundles: BundleSummary[];

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
    app = await bootApp();
    tokens = {};
    for (const who of ['admin', 'manager.eng', 'manager.sales', 'ravi', 'omar']) tokens[who] = (await login(app, who)).token;
    bundles = (await request(app.getHttpServer()).get('/api/v1/bundles').set('authorization', `Bearer ${tokens['manager.eng']}`).expect(200)).body;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const bundle = (key: string) => bundles.find((b) => b.title.startsWith(key))!;
  const assign = (who: string, body: Record<string, unknown>) =>
    http().post('/api/v1/assignments').set('authorization', `Bearer ${tokens[who]}`).send(body);
  const base = (assigneeIds: string[]) => ({
    assigneeIds,
    bundleId: bundle('AI-TOOL-USAGE').id,
    reason: 'BENCH',
    startDate: '2026-12-15',
    dueDate: '2026-12-16',
    hoursPerDay: 4,
  });

  it('lists bundles with their courses in order', () => {
    expect(bundles).toHaveLength(4);
    expect(bundle('ENG-ONBOARD-01').courses.map((c) => c.title)).toEqual(['Git Fundamentals', 'Security Awareness', 'Responsible AI Tool Usage']);
  });

  it('refuses when the employee has no bench time at all in the next 26 weeks', async () => {
    const unfill = await fillWithProjects(db, users.ravi!, '2026-12-14');
    try {
      const res = await assign('manager.eng', { ...base([users.ravi!]), startDate: '2026-12-14', hoursPerDay: 1 }).expect(422);
      expect(res.body.error).toMatchObject({ code: 'NOT_ENOUGH_BENCH_TIME', details: { userId: users.ravi } });
      expect(res.body.error.message).toContain('RAVI KUMAR SHAH has no bench time');
    } finally {
      await unfill();
    }
  });

  it('previews each finish date without saving anything', async () => {
    const before = await db.selectFrom('assignments').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    const res = await http()
      .post('/api/v1/assignments/preview')
      .set('authorization', `Bearer ${tokens['manager.eng']}`)
      .send({ ...base([users.ravi!, users.kiran!]), bundleId: bundle('ENG-ONBOARD-01').id, startDate: '2026-12-14', dueDate: '2026-12-16', hoursPerDay: 4 })
      .expect(200);
    expect(res.body).toMatchObject({ requiredHours: 6, optionalHours: 0 });
    const ravi = res.body.results.find((r: { userId: string }) => r.userId === users.ravi);
    expect(ravi).toMatchObject({ finishDate: '2026-12-18', shortfallHours: 0, lateForDue: true });
    const after = await db.selectFrom('assignments').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    expect(Number(after.n)).toBe(Number(before.n));
  });

  it('refuses bundles whose required courses have no estimated hours', async () => {
    const ai = bundle('AI-TOOL-USAGE').courses[0]!;
    const version = await db.selectFrom('courses').select('current_version_id').where('id', '=', ai.id).executeTakeFirstOrThrow();
    await db.updateTable('course_versions').set({ estimated_hours: 0 }).where('id', '=', version.current_version_id!).execute();
    try {
      const res = await assign('manager.eng', base([users.kiran!])).expect(422);
      expect(res.body.error.code).toBe('COURSES_MISSING_HOURS');
      expect(res.body.error.message).toContain('Responsible AI Tool Usage');
    } finally {
      await db.updateTable('course_versions').set({ estimated_hours: 1.5 }).where('id', '=', version.current_version_id!).execute();
    }
  });

  it('schedules learning into bench hours and records event and audit entries', async () => {
    const res = await assign('manager.eng', base([users.kiran!])).expect(201);
    const [assignmentId] = res.body.assignmentIds as string[];

    const matrix = (
      await http().get('/api/v1/matrix/weekly?weekStart=2026-12-14').set('authorization', `Bearer ${tokens['manager.eng']}`).expect(200)
    ).body as WeeklyMatrixResponse;
    const kiran = matrix.rows.find((r) => r.user.id === users.kiran)!;
    expect(kiran.summary).toMatchObject({ deployedHours: 3, trainingHours: 1.5, benchHours: 35.5 });
    expect(kiran.days[1]!.blocks[0]).toMatchObject({ kind: 'LEARNING', title: 'Responsible AI Tool Usage', hours: 1.5, blockType: 'LEARNING' });
    // The block links to its enrollment so the matrix can open the course details (Q10).
    const enrollment = await db.selectFrom('enrollments').select('id').where('assignment_id', '=', assignmentId!).executeTakeFirstOrThrow();
    expect(kiran.days[1]!.blocks[0]!.enrollmentId).toBe(enrollment.id);
    // Each enrollment starts with its version's attempt limit (Responsible AI quiz: 3).
    const limits = await db
      .selectFrom('enrollments as e')
      .innerJoin('course_versions as v', 'v.id', 'e.course_version_id')
      .select(['e.allowed_attempts', 'v.max_attempts'])
      .where('e.assignment_id', '=', assignmentId!)
      .execute();
    expect(limits.length).toBeGreaterThan(0);
    expect(limits.every((l) => l.allowed_attempts === l.max_attempts)).toBe(true);
    expect(limits.some((l) => l.allowed_attempts === 3)).toBe(true);
    const saved = await db.selectFrom('assignments').select(['end_date', 'due_date']).where('id', '=', assignmentId!).executeTakeFirstOrThrow();
    expect(saved).toEqual({ end_date: '2026-12-15', due_date: '2026-12-16' });

    const event = await db.selectFrom('domain_events').selectAll().where('aggregate_id', '=', assignmentId!).executeTakeFirstOrThrow();
    expect(event.event_type).toBe('assignment.created');
    const audit = await db.selectFrom('audit_logs').selectAll().where('resource_id', '=', assignmentId!).executeTakeFirstOrThrow();
    expect(audit.action).toBe('assignment.create');
    expect(audit.actor_id).toBe(users.mgrEng);
  });

  it('is all-or-nothing across several employees', async () => {
    const before = await db.selectFrom('assignments').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    const unfill = await fillWithProjects(db, users.priya!, '2026-12-15');
    try {
      await assign('manager.eng', { ...base([users.nina!, users.priya!]) }).expect(422);
    } finally {
      await unfill();
    }
    const after = await db.selectFrom('assignments').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    expect(Number(after.n)).toBe(Number(before.n));
  });

  it('does not let a manager assign outside their team or an employee assign at all', async () => {
    await assign('manager.eng', base([users.sofia!])).expect(403);
    await assign('ravi', base([users.ravi!])).expect(403);
  });

  it('validates the request body', async () => {
    const res = await assign('manager.eng', { ...base([users.nina!]), dueDate: '2026-12-01' }).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    await assign('manager.eng', { ...base([users.nina!]), hoursPerDay: 0.25 }).expect(400);
  });

  it('shows assignments in the employee’s My Learning list', async () => {
    const res = await http().get('/api/v1/me/assignments').set('authorization', `Bearer ${tokens.omar}`).expect(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ reason: 'BENCH', dueDate: '2026-12-18', progressPct: 20 });
    expect(res.body[0].courses.map((c: { title: string }) => c.title)).toEqual(['Git Fundamentals', 'Security Awareness', 'Responsible AI Tool Usage']);
  });

  it('syncs allocations from the resource system (admin only)', async () => {
    const payload = {
      records: [
        {
          employee_email: 'nina@skillforge.test',
          week_start: '2026-12-14',
          model: 'FLOATING',
          daily_allocations: [
            { date: '2026-12-17', project: 'Lumen Health', hours: 5 },
            { date: '2026-12-17', project: 'Lumen Health', hours: 1 },
          ],
        },
        { employee_email: 'ghost@skillforge.test', week_start: '2026-12-14', model: 'BENCH', daily_allocations: [] },
        { employee_email: 'omar@skillforge.test', week_start: '2026-12-14', model: 'BENCH', daily_allocations: [{ date: '2026-12-25', project: 'X', hours: 1 }] },
      ],
    };
    await http().post('/api/v1/integrations/resource-sync').set('authorization', `Bearer ${tokens['manager.eng']}`).send(payload).expect(403);
    const res = await http().post('/api/v1/integrations/resource-sync').set('authorization', `Bearer ${tokens.admin}`).send(payload).expect(200);
    expect(res.body.summary).toEqual({ updated: 1, unknown_employee: 1, invalid: 1, failed: 0 });
    expect(res.body.results.map((r: { employee_email: string; status: string }) => [r.employee_email, r.status])).toEqual([
      ['nina@skillforge.test', 'updated'],
      ['ghost@skillforge.test', 'unknown_employee'],
      ['omar@skillforge.test', 'invalid'],
    ]);

    const matrix = (
      await http().get('/api/v1/matrix/weekly?weekStart=2026-12-14').set('authorization', `Bearer ${tokens.admin}`).expect(200)
    ).body as WeeklyMatrixResponse;
    const nina = matrix.rows.find((r) => r.user.id === users.nina)!;
    expect(nina.user.resourceModel).toBe('FLOATING');
    expect(nina.days[3]!.blocks).toEqual([{ kind: 'PROJECT', title: 'Lumen Health', hours: 6 }]);

    // Re-syncing the same week replaces, not duplicates.
    await http().post('/api/v1/integrations/resource-sync').set('authorization', `Bearer ${tokens.admin}`).send(payload).expect(200);
    const rows = await db.selectFrom('resource_allocations').selectAll().where('user_id', '=', users.nina!).execute();
    expect(rows).toHaveLength(1);
  });

  it('scopes the user list and keeps the audit log to tenant-wide readers', async () => {
    const mine = await http().get('/api/v1/users').set('authorization', `Bearer ${tokens['manager.sales']}`).expect(200);
    expect(mine.body.map((u: { fullName: string }) => u.fullName).sort()).toEqual(['DANIELA CRUZ', 'LIAM OCONNOR', 'SOFIA ROSSI']);
    await http().get('/api/v1/audit-logs').set('authorization', `Bearer ${tokens['manager.eng']}`).expect(403);
    const audit = await http().get('/api/v1/audit-logs?limit=5').set('authorization', `Bearer ${tokens.admin}`).expect(200);
    expect(audit.body.entries.length).toBe(5);
    expect(audit.body.nextBefore).toBe(audit.body.entries[4].id);
    const next = await http().get(`/api/v1/audit-logs?limit=5&before=${audit.body.nextBefore}`).set('authorization', `Bearer ${tokens.admin}`).expect(200);
    expect(next.body.entries[0].id).toBeLessThan(audit.body.nextBefore);
    // Filters: by action prefix and by person, with the person's name joined in.
    const created = await http().get('/api/v1/audit-logs?action=assignment.').set('authorization', `Bearer ${tokens.admin}`).expect(200);
    expect(created.body.entries.length).toBeGreaterThan(0);
    expect(created.body.entries.every((e: { action: string }) => e.action.startsWith('assignment.'))).toBe(true);
    const by = created.body.entries[0].actor.id as string;
    const mineOnly = await http().get(`/api/v1/audit-logs?actorId=${by}`).set('authorization', `Bearer ${tokens.admin}`).expect(200);
    expect(mineOnly.body.entries.every((e: { actor: { id: string; fullName: string } }) => e.actor.id === by && e.actor.fullName)).toBe(true);
    const future = await http().get('/api/v1/audit-logs?from=2099-01-01').set('authorization', `Bearer ${tokens.admin}`).expect(200);
    expect(future.body.entries).toEqual([]);
  });

  it('limits department-scoped admins to their department', async () => {
    // Give the sales manager an extra L&D Admin role scoped to the Sales department only.
    const sales = await db.selectFrom('departments').select('id').where('name', '=', 'Sales').executeTakeFirstOrThrow();
    const lnd = await db.selectFrom('roles').select('id').where('code', '=', 'LND_ADMIN').executeTakeFirstOrThrow();
    await db.insertInto('user_roles').values({ id: newId(), user_id: users.mgrSales!, role_id: lnd.id, scope_type: 'DEPARTMENT', scope_id: sales.id }).execute();
    const token = (await login(app, 'manager.sales')).token;

    const res = await http()
      .post('/api/v1/integrations/resource-sync')
      .set('authorization', `Bearer ${token}`)
      .send({
        records: [
          { employee_email: 'ravi@skillforge.test', week_start: '2026-12-14', model: 'BENCH', daily_allocations: [] },
          { employee_email: 'liam@skillforge.test', week_start: '2026-12-14', model: 'DEDICATED', daily_allocations: [] },
        ],
      })
      .expect(200);
    expect(res.body.summary).toEqual({ updated: 1, unknown_employee: 1, invalid: 0, failed: 0 });
    // Someone outside the caller's scope is reported like an unknown person.
    expect(res.body.results[0]).toMatchObject({ employee_email: 'ravi@skillforge.test', status: 'unknown_employee' });
    await http().get('/api/v1/audit-logs').set('authorization', `Bearer ${token}`).expect(403);
  });
});
