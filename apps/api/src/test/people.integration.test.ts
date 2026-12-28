import type { NestExpressApplication } from '@nestjs/platform-express';
import type { OffboardResult, PeoplePage, PeopleImportPreview, PersonDetail, PersonWithPassword } from '@skillforge/shared';
import Redis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { bootApp, forgetAccessRevocations, login, resetDatabase, TEST_REDIS_URL } from './helpers';

const D = 'skillforge.test';

/** ADR-030: the People screen, roles and leavers. */
describe('People screen: people, roles and leavers', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let otherCompany: { userId: string; deptId: string };
  const dept: Record<string, string> = {};

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'manager.eng', 'ravi', 'auditor']) tokens[who] = (await login(app, who)).token;
    for (const d of await db.selectFrom('departments').select(['id', 'name']).where('tenant_id', '=', tenantId).execute()) dept[d.name] = d.id;
    // A second company, whose ids must never work here.
    const otherTenant = newId();
    await db.insertInto('tenants').values({ id: otherTenant, name: 'Other Co', primary_domain: 'other.test', settings: '{}' }).execute();
    otherCompany = { userId: newId(), deptId: newId() };
    await db.insertInto('departments').values({ id: otherCompany.deptId, tenant_id: otherTenant, name: 'Elsewhere' }).execute();
    await db.insertInto('users').values({ id: otherCompany.userId, tenant_id: otherTenant, email: 'someone@other.test', full_name: 'SOMEONE ELSE' }).execute();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const auth = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const list = async (who: string, query: Record<string, string> = {}) => (await http().get('/api/v1/people').set(auth(who)).query(query).expect(200)).body as PeoplePage;
  const roleCodes = async (userId: string) =>
    (await db.selectFrom('user_roles as ur').innerJoin('roles as r', 'r.id', 'ur.role_id').select(['r.code', 'ur.scope_type']).where('ur.user_id', '=', userId).orderBy('r.code').execute()).map(
      (r) => `${r.code}:${r.scope_type}`,
    );
  const audits = (action: string, resourceId: string) =>
    db.selectFrom('audit_logs').select(['action', 'actor_id', 'details']).where('action', '=', action).where('resource_id', '=', resourceId).orderBy('id').execute();
  const errorCode = (res: request.Response) => (res.body as { error: { code: string; message: string } }).error;

  describe('access', () => {
    it('is only for people who manage users', async () => {
      for (const who of ['manager.eng', 'ravi', 'auditor']) {
        await http().get('/api/v1/people').set(auth(who)).expect(403);
        await http().post('/api/v1/people').set(auth(who)).send({ email: `x@${D}`, fullName: 'X' }).expect(403);
        await http().put(`/api/v1/people/${users.ravi}/roles`).set(auth(who)).send({ roles: ['MANAGER'] }).expect(403);
        await http().post(`/api/v1/people/${users.ravi}/offboard`).set(auth(who)).expect(403);
      }
      await http().get('/api/v1/people').expect(401);
    });
  });

  describe('list and detail', () => {
    it('pages in the database and filters by search, department, manager, role and status', async () => {
      const first = await list('lnd', { pageSize: '5' });
      expect(first.total).toBe(13);
      expect(first.items).toHaveLength(5);
      expect(first.items.map((p) => p.fullName)).toEqual([...first.items.map((p) => p.fullName)].sort());
      const third = await list('lnd', { pageSize: '5', page: '3' });
      expect(third.items).toHaveLength(3);
      expect(new Set([...first.items, ...third.items].map((p) => p.id)).size).toBe(8);

      expect((await list('lnd', { q: 'priya' })).items.map((p) => p.email)).toEqual([`priya@${D}`]);
      expect((await list('lnd', { q: 'E20' })).items.map((p) => p.fullName)).toEqual(['LIAM OCONNOR', 'SOFIA ROSSI']);
      expect((await list('lnd', { q: '%' })).total).toBe(0);
      expect((await list('lnd', { departmentId: dept.Sales! })).items.map((p) => p.fullName)).toEqual(['DANIELA CRUZ', 'LIAM OCONNOR', 'SOFIA ROSSI']);
      expect((await list('lnd', { managerId: users.mgrEng! })).total).toBe(6);
      expect((await list('lnd', { role: 'MANAGER' })).items.map((p) => p.fullName)).toEqual(['DANIELA CRUZ', 'MARCUS REID']);
      const supers = await list('lnd', { role: 'SUPER_ADMIN' });
      expect(supers.items.map((p) => p.email)).toEqual([`admin@${D}`]);
      expect(supers.items[0]).toMatchObject({ roles: ['SUPER_ADMIN'], status: 'ACTIVE', passwordStatus: 'NONE', department: { name: 'Operations' } });
      expect((await list('lnd', { status: 'OFFBOARDED' })).total).toBe(0);
      // A department of another company simply matches nobody.
      expect((await list('lnd', { departmentId: otherCompany.deptId })).total).toBe(0);
      await http().get('/api/v1/people').set(auth('lnd')).query({ pageSize: '1000' }).expect(400);
      await http().get('/api/v1/people').set(auth('lnd')).query({ role: 'OWNER' }).expect(400);
    });

    it('shows one person with what the viewer may change', async () => {
      const ravi = (await http().get(`/api/v1/people/${users.ravi}`).set(auth('lnd')).expect(200)).body as PersonDetail;
      expect(ravi).toMatchObject({ fullName: 'RAVI KUMAR SHAH', roles: ['EMPLOYEE'], manager: { fullName: 'MARCUS REID' }, canEdit: true, grantableRoles: ['MANAGER', 'EMPLOYEE'] });
      expect(ravi.rolesNote).toMatch(/Only a Super Admin can change Super Admin, L&D Admin and Auditor roles/);
      expect(ravi.workHours).toEqual([8, 8, 8, 8, 8]);
      const marcus = (await http().get(`/api/v1/people/${users.mgrEng}`).set(auth('admin')).expect(200)).body as PersonDetail;
      expect(marcus.directReports).toHaveLength(6);
      expect(marcus.grantableRoles).toEqual(['SUPER_ADMIN', 'LND_ADMIN', 'MANAGER', 'EMPLOYEE', 'AUDITOR']);
      expect(marcus.rolesNote).toBeNull();
      const admin = (await http().get(`/api/v1/people/${users.admin}`).set(auth('lnd')).expect(200)).body as PersonDetail;
      expect(admin).toMatchObject({ canEdit: false, grantableRoles: [], notEditableReason: 'Only a Super Admin can change a person who is Super Admin.' });
      const self = (await http().get(`/api/v1/people/${users.admin}`).set(auth('admin')).expect(200)).body as PersonDetail;
      expect(self.grantableRoles).toEqual([]);
      expect(self.rolesNote).toMatch(/your own roles/);
    });

    it('answers "not found" for unknown ids and people of another company', async () => {
      await http().get(`/api/v1/people/${newId()}`).set(auth('lnd')).expect(404);
      await http().get(`/api/v1/people/${otherCompany.userId}`).set(auth('lnd')).expect(404);
      await http().patch(`/api/v1/people/${otherCompany.userId}`).set(auth('admin')).send({ fullName: 'X' }).expect(404);
      await http().put(`/api/v1/people/${otherCompany.userId}/roles`).set(auth('admin')).send({ roles: ['MANAGER'] }).expect(404);
      await http().post(`/api/v1/people/${otherCompany.userId}/offboard`).set(auth('admin')).expect(404);
      await http().post(`/api/v1/people/${otherCompany.userId}/reactivate`).set(auth('admin')).expect(404);
      await http().get('/api/v1/people/not-a-uuid').set(auth('lnd')).expect(400);
    });
  });

  describe('adding people', () => {
    it('adds a person with a temporary password, Employee and Manager roles, audited without the password', async () => {
      const res = await http()
        .post('/api/v1/people')
        .set(auth('lnd'))
        .send({ email: `Zara.Ahmed@${D}`, fullName: 'ZARA AHMED', jobTitle: 'QA Lead', departmentId: dept.Engineering, managerId: users.mgrEng, roles: ['MANAGER'] })
        .expect(201);
      const body = res.body as PersonWithPassword;
      expect(body.temporaryPassword!.length).toBeGreaterThanOrEqual(12);
      expect(body.person).toMatchObject({ email: `zara.ahmed@${D}`, roles: ['MANAGER', 'EMPLOYEE'], passwordStatus: 'TEMPORARY', department: { name: 'Engineering' }, manager: { id: users.mgrEng } });
      users.zara = body.person.id;
      expect(await roleCodes(users.zara)).toEqual(['EMPLOYEE:SELF', 'MANAGER:TENANT']);
      const created = await audits('user.create', users.zara);
      expect(created).toHaveLength(1);
      expect(created[0]!.details).toMatchObject({ source: 'people_screen', fields: { email: `zara.ahmed@${D}`, department: 'Engineering', manager: `manager.eng@${D}`, roles: ['MANAGER', 'EMPLOYEE'] } });
      expect(JSON.stringify(created[0]!.details)).not.toContain(body.temporaryPassword);
      expect((await audits('user.role_grant', users.zara)).map((a) => (a.details as { role: string }).role)).toEqual(['MANAGER']);
      // The temporary password works once, then the person must choose their own.
      const signIn = await http().post('/api/v1/auth/password-login').send({ email: `zara.ahmed@${D}`, password: body.temporaryPassword }).expect(200);
      expect(signIn.body.changeToken).toBeTruthy();
    });

    it('refuses duplicate emails, other domains, unknown departments and managers', async () => {
      const add = (extra: Record<string, unknown>) => http().post('/api/v1/people').set(auth('lnd')).send({ email: `new.one@${D}`, fullName: 'NEW ONE', ...extra });
      expect(errorCode(await add({ email: `RAVI@${D}` }).expect(409)).code).toBe('EMAIL_TAKEN');
      expect(errorCode(await add({ email: 'new.one@other.test' }).expect(422)).code).toBe('EMAIL_DOMAIN');
      expect(errorCode(await add({ departmentId: otherCompany.deptId }).expect(422)).code).toBe('DEPARTMENT_NOT_FOUND');
      expect(errorCode(await add({ managerId: otherCompany.userId }).expect(422)).code).toBe('MANAGER_INVALID');
      await add({ email: 'not an email' }).expect(400);
      await add({ fullName: '' }).expect(400);
      expect(await db.selectFrom('users').select('id').where('email', '=', `new.one@${D}`).executeTakeFirst()).toBeUndefined();
    });

    it('lets L&D Admins give only Manager; Super Admins any role', async () => {
      for (const role of ['SUPER_ADMIN', 'LND_ADMIN', 'AUDITOR']) {
        const res = await http().post('/api/v1/people').set(auth('lnd')).send({ email: `esc.${role.toLowerCase()}@${D}`, fullName: 'ESCALATION TRY', roles: [role] }).expect(403);
        expect(errorCode(res).message).toMatch(/^Only a Super Admin can give the/);
      }
      expect(await db.selectFrom('users').select('id').where('email', 'like', `esc.%`).execute()).toHaveLength(0);
      const auditor = (await http().post('/api/v1/people').set(auth('admin')).send({ email: `new.auditor@${D}`, fullName: 'NEW AUDITOR', roles: ['AUDITOR'] }).expect(201)).body as PersonWithPassword;
      users.newAuditor = auditor.person.id;
      expect(await roleCodes(users.newAuditor)).toEqual(['AUDITOR:TENANT', 'EMPLOYEE:SELF']);
    });
  });

  describe('changing details', () => {
    it('changes only what is sent and audits before and after', async () => {
      const res = await http().patch(`/api/v1/people/${users.zara}`).set(auth('lnd')).send({ fullName: 'ZARA AHMED KHAN', departmentId: dept['Python Developers'], jobTitle: null }).expect(200);
      expect(res.body).toMatchObject({ fullName: 'ZARA AHMED KHAN', jobTitle: null, department: { name: 'Python Developers' }, manager: { id: users.mgrEng } });
      const [entry] = await audits('user.update', users.zara!);
      expect(entry!.details).toMatchObject({
        source: 'people_screen',
        changes: { fullName: { from: 'ZARA AHMED', to: 'ZARA AHMED KHAN' }, department: { from: 'Engineering', to: 'Python Developers' }, jobTitle: { from: 'QA Lead', to: null } },
      });
      // Sending the same values again changes nothing and writes no entry.
      await http().patch(`/api/v1/people/${users.zara}`).set(auth('lnd')).send({ fullName: 'ZARA AHMED KHAN' }).expect(200);
      expect(await audits('user.update', users.zara!)).toHaveLength(1);
      await http().patch(`/api/v1/people/${users.zara}`).set(auth('lnd')).send({}).expect(400);
    });

    it('keeps emails unique in the company and on its domain', async () => {
      expect(errorCode(await http().patch(`/api/v1/people/${users.zara}`).set(auth('lnd')).send({ email: `priya@${D}` }).expect(409)).code).toBe('EMAIL_TAKEN');
      expect(errorCode(await http().patch(`/api/v1/people/${users.zara}`).set(auth('lnd')).send({ email: `zara@other.test` }).expect(422)).code).toBe('EMAIL_DOMAIN');
      await http().patch(`/api/v1/people/${users.zara}`).set(auth('lnd')).send({ email: `zara.khan@${D}` }).expect(200);
      const [, entry] = await audits('user.update', users.zara!);
      expect(entry!.details).toMatchObject({ changes: { email: { from: `zara.ahmed@${D}`, to: `zara.khan@${D}` } } });
    });

    it('refuses manager loops, self-management and inactive or foreign managers', async () => {
      // Zara reports to Marcus, so Marcus cannot report to Zara.
      expect(errorCode(await http().patch(`/api/v1/people/${users.mgrEng}`).set(auth('lnd')).send({ managerId: users.zara }).expect(422)).code).toBe('MANAGER_LOOP');
      // Two levels: Ravi reports to Marcus; Marcus cannot report to someone under Ravi either.
      await http().patch(`/api/v1/people/${users.nina}`).set(auth('lnd')).send({ managerId: users.ravi }).expect(200);
      expect(errorCode(await http().patch(`/api/v1/people/${users.mgrEng}`).set(auth('lnd')).send({ managerId: users.nina }).expect(422)).code).toBe('MANAGER_LOOP');
      await http().patch(`/api/v1/people/${users.nina}`).set(auth('lnd')).send({ managerId: users.mgrEng }).expect(200);
      expect(errorCode(await http().patch(`/api/v1/people/${users.ravi}`).set(auth('lnd')).send({ managerId: users.ravi }).expect(422)).code).toBe('MANAGER_INVALID');
      expect(errorCode(await http().patch(`/api/v1/people/${users.ravi}`).set(auth('lnd')).send({ managerId: otherCompany.userId }).expect(422)).code).toBe('MANAGER_INVALID');
      // Clearing the manager is allowed.
      await http().patch(`/api/v1/people/${users.newAuditor}`).set(auth('admin')).send({ managerId: null }).expect(200);
    });

    it('stops L&D Admins changing Super Admins, other L&D Admins and Auditors', async () => {
      for (const who of ['admin', 'auditor', 'newAuditor']) {
        const res = await http().patch(`/api/v1/people/${users[who]}`).set(auth('lnd')).send({ email: `taken.over@${D}` }).expect(403);
        expect(errorCode(res).message).toMatch(/^Only a Super Admin can change a person who is/);
      }
      await http().patch(`/api/v1/people/${users.lnd}`).set(auth('lnd')).send({ jobTitle: 'Head of L&D' }).expect(403);
      // A Super Admin may.
      await http().patch(`/api/v1/people/${users.lnd}`).set(auth('admin')).send({ jobTitle: 'Head of L&D' }).expect(200);
    });
  });

  describe('roles', () => {
    it('lets an L&D Admin give and take away Manager; Employee always stays', async () => {
      const granted = (await http().put(`/api/v1/people/${users.ravi}/roles`).set(auth('lnd')).send({ roles: ['MANAGER'] }).expect(200)).body as PersonDetail;
      expect(granted.roles).toEqual(['MANAGER', 'EMPLOYEE']);
      expect(await roleCodes(users.ravi!)).toEqual(['EMPLOYEE:SELF', 'MANAGER:TENANT']);
      const [grant] = await audits('user.role_grant', users.ravi!);
      expect(grant).toMatchObject({ actor_id: users.lnd });
      expect(grant!.details).toMatchObject({ role: 'MANAGER', scope: 'TENANT', before: ['EMPLOYEE'], after: ['MANAGER', 'EMPLOYEE'] });
      // The new role is in Ravi's next session.
      expect((await login(app, 'ravi')).body.user.roles).toContain('MANAGER');

      const revoked = (await http().put(`/api/v1/people/${users.ravi}/roles`).set(auth('lnd')).send({ roles: [] }).expect(200)).body as PersonDetail;
      expect(revoked.roles).toEqual(['EMPLOYEE']);
      const [revoke] = await audits('user.role_revoke', users.ravi!);
      expect(revoke!.details).toMatchObject({ role: 'MANAGER', before: ['MANAGER', 'EMPLOYEE'], after: ['EMPLOYEE'] });
      // Same set again: nothing written.
      await http().put(`/api/v1/people/${users.ravi}/roles`).set(auth('lnd')).send({ roles: ['EMPLOYEE'] }).expect(200);
      expect(await audits('user.role_revoke', users.ravi!)).toHaveLength(1);
    });

    it('refuses escalation by an L&D Admin', async () => {
      for (const role of ['SUPER_ADMIN', 'LND_ADMIN', 'AUDITOR']) {
        const res = await http().put(`/api/v1/people/${users.ravi}/roles`).set(auth('lnd')).send({ roles: [role] }).expect(403);
        expect(errorCode(res).message).toMatch(/^Only a Super Admin can give the/);
      }
      expect(await roleCodes(users.ravi!)).toEqual(['EMPLOYEE:SELF']);
      // Nor can they take away a role they cannot give.
      await http().put(`/api/v1/people/${users.auditor}/roles`).set(auth('lnd')).send({ roles: [] }).expect(403);
      await http().put(`/api/v1/people/${users.newAuditor}/roles`).set(auth('lnd')).send({ roles: ['AUDITOR', 'MANAGER'] }).expect(403);
      expect(await roleCodes(users.newAuditor!)).toEqual(['AUDITOR:TENANT', 'EMPLOYEE:SELF']);
      await http().put(`/api/v1/people/${users.ravi}/roles`).set(auth('lnd')).send({ roles: ['OWNER'] }).expect(400);
    });

    it('refuses changes to one’s own roles, for everyone', async () => {
      const lnd = await http().put(`/api/v1/people/${users.lnd}/roles`).set(auth('lnd')).send({ roles: ['LND_ADMIN', 'SUPER_ADMIN'] }).expect(403);
      expect(errorCode(lnd).message).toMatch(/your own roles/);
      await http().put(`/api/v1/people/${users.admin}/roles`).set(auth('admin')).send({ roles: [] }).expect(403);
      expect(await roleCodes(users.lnd!)).toEqual(['LND_ADMIN:TENANT']);
    });

    it('lets a Super Admin give and take away any role, but never from the last active Super Admin', async () => {
      const second = (await http().post('/api/v1/people').set(auth('admin')).send({ email: `second.admin@${D}`, fullName: 'SECOND ADMIN', roles: ['SUPER_ADMIN'] }).expect(201)).body as PersonWithPassword;
      users.second = second.person.id;
      tokens.second = (await login(app, 'second.admin')).token;
      // The second Super Admin takes the role from the first: allowed, one remains.
      await http().put(`/api/v1/people/${users.admin}/roles`).set(auth('second')).send({ roles: [] }).expect(200);
      expect(await roleCodes(users.admin!)).toEqual(['EMPLOYEE:SELF']);
      // The first one's access token, which still says Super Admin, stops working at once.
      expect(errorCode(await http().get('/api/v1/people').set(auth('admin')).expect(401)).code).toBe('SESSION_REVOKED');
      // Even with a stale token (marker lost, for example Redis emptied), the demoted admin is refused: decisions
      // use the roles the database has now (security review L2), so the second stays the last Super Admin.
      await forgetAccessRevocations();
      const stale = await http().put(`/api/v1/people/${users.second}/roles`).set(auth('admin')).send({ roles: [] }).expect(403);
      expect(errorCode(stale).message).toMatch(/no longer allow/);
      await http().post(`/api/v1/people/${users.second}/offboard`).set(auth('admin')).expect(403);
      expect(await roleCodes(users.second!)).toEqual(['EMPLOYEE:SELF', 'SUPER_ADMIN:TENANT']);
      // Put things back.
      await http().put(`/api/v1/people/${users.admin}/roles`).set(auth('second')).send({ roles: ['SUPER_ADMIN'] }).expect(200);
      // Roles changed again, so the old token ended: sign in again with Super Admin back.
      tokens.admin = (await login(app, 'admin')).token;
      await http().put(`/api/v1/people/${users.lnd}/roles`).set(auth('admin')).send({ roles: ['LND_ADMIN', 'AUDITOR'] }).expect(200);
      expect(await roleCodes(users.lnd!)).toEqual(['AUDITOR:TENANT', 'EMPLOYEE:SELF', 'LND_ADMIN:TENANT']);
      await http().put(`/api/v1/people/${users.lnd}/roles`).set(auth('admin')).send({ roles: ['LND_ADMIN'] }).expect(200);
      // L&D's roles changed too, so that token ended: sign in again for the next tests.
      tokens.lnd = (await login(app, 'lnd')).token;
    });
  });

  describe('leavers', () => {
    let leaver: string;
    let assignmentId: string;
    let history: { certificates: number; enrollments: number; audit: number };

    it('deactivates a leaver: signed out, open assignments cancelled, reports moved up, history kept', async () => {
      // Kiran has a certificate (or not) and results; give Kiran an open assignment with training ahead and behind.
      leaver = users.kiran!;
      const bundle = await db.selectFrom('bundles').select('id').where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
      const course = await db.selectFrom('courses').select('id').where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
      assignmentId = newId();
      await db.insertInto('assignments').values({ id: assignmentId, tenant_id: tenantId, assignee_id: leaver, assigned_by_id: users.lnd!, bundle_id: bundle.id, reason: 'BENCH' }).execute();
      await db
        .insertInto('learning_schedule_blocks')
        .values([
          { id: newId(), tenant_id: tenantId, user_id: leaver, assignment_id: assignmentId, course_id: course.id, schedule_date: '2026-12-01', planned_hours: 2 },
          { id: newId(), tenant_id: tenantId, user_id: leaver, assignment_id: assignmentId, course_id: course.id, schedule_date: '2027-01-05', planned_hours: 2 },
        ])
        .execute();
      // Kiran manages one person (so the reports move) and reports to Marcus.
      await http().patch(`/api/v1/people/${users.omar}`).set(auth('lnd')).send({ managerId: leaver }).expect(200);
      const count = async () => ({
        certificates: (await db.selectFrom('certificates').select('id').where('user_id', '=', leaver).execute()).length,
        enrollments: (await db.selectFrom('enrollments as e').innerJoin('assignments as a', 'a.id', 'e.assignment_id').select('e.id').where('a.assignee_id', '=', leaver).execute()).length,
        audit: (await db.selectFrom('audit_logs').select('id').where('actor_id', '=', leaver).execute()).length,
      });
      const kiran = await login(app, 'kiran');
      const redis = new Redis(TEST_REDIS_URL);
      expect(await redis.exists(`sftest:rtu:${leaver}`)).toBe(1);
      history = await count();

      const res = (await http().post(`/api/v1/people/${leaver}/offboard`).set(auth('lnd')).expect(200)).body as OffboardResult;
      expect(res).toMatchObject({ cancelledAssignments: 1, movedReports: 1, newManager: { id: users.mgrEng, fullName: 'MARCUS REID' } });
      expect(res.person).toMatchObject({ status: 'OFFBOARDED', openAssignments: 0 });
      expect(res.person.offboardedAt).not.toBeNull();

      // Signed out everywhere at once, and cannot sign in or renew a session.
      expect(await redis.exists(`sftest:rtu:${leaver}`)).toBe(0);
      redis.disconnect();
      await http().post('/api/v1/auth/refresh').set('cookie', kiran.cookie).expect(401);
      // The access token Kiran already holds stops working at once too (no 15-minute tail).
      expect(errorCode(await http().get('/api/v1/auth/me').set('authorization', `Bearer ${kiran.token}`).expect(401)).code).toBe('SESSION_REVOKED');
      await http().post('/api/v1/auth/dev-login').send({ email: `kiran@${D}` }).expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));

      const a = await db.selectFrom('assignments').select(['status', 'cancel_reason', 'cancelled_by', 'cancelled_at']).where('id', '=', assignmentId).executeTakeFirstOrThrow();
      expect(a).toMatchObject({ status: 'CANCELLED', cancel_reason: 'Person left', cancelled_by: users.lnd });
      // Cancelled through the Assignments page's cancel step: its own audit entry and outbox event.
      const [cancelEntry] = await audits('assignment.cancel', assignmentId);
      expect(cancelEntry!.details).toMatchObject({ reason: 'Person left', assigneeId: leaver, blocksRemoved: 1 });
      const event = await db.selectFrom('domain_events').select('event_type').where('aggregate_id', '=', assignmentId).executeTakeFirstOrThrow();
      expect(event.event_type).toBe('assignment.cancelled');
      const blocks = await db.selectFrom('learning_schedule_blocks').select('schedule_date').where('assignment_id', '=', assignmentId).execute();
      expect(blocks.map((b) => String(b.schedule_date).slice(0, 10))).toEqual(['2026-12-01']);
      const omar = await db.selectFrom('users').select('manager_id').where('id', '=', users.omar!).executeTakeFirstOrThrow();
      expect(omar.manager_id).toBe(users.mgrEng);
      expect(await count()).toEqual(history);

      const [entry] = await audits('user.offboard', leaver);
      expect(entry).toMatchObject({ actor_id: users.lnd });
      expect(entry!.details).toMatchObject({ source: 'people_screen', statusBefore: 'ACTIVE', statusAfter: 'OFFBOARDED', cancelledAssignments: [assignmentId], cancelReason: 'Person left', movedReports: [users.omar], reportsMovedTo: users.mgrEng });

      expect((await list('lnd', { q: 'kiran' })).total).toBe(0);
      expect((await list('lnd', { status: 'OFFBOARDED' })).items.map((p) => p.fullName)).toEqual(['KIRAN JOSHI']);
      expect((await list('lnd', { status: 'ALL', q: 'kiran' })).total).toBe(1);
    });

    it('moves reports to no one when the leaver has no manager', async () => {
      await http().patch(`/api/v1/people/${users.liam}`).set(auth('lnd')).send({ managerId: users.second }).expect(200);
      const res = (await http().post(`/api/v1/people/${users.second}/offboard`).set(auth('admin')).expect(200)).body as OffboardResult;
      expect(res).toMatchObject({ movedReports: 1, newManager: null });
      expect((await db.selectFrom('users').select('manager_id').where('id', '=', users.liam!).executeTakeFirstOrThrow()).manager_id).toBeNull();
    });

    it('refuses self-deactivation, protected people, repeats, and leavers as managers or role holders', async () => {
      expect(errorCode(await http().post(`/api/v1/people/${users.lnd}/offboard`).set(auth('lnd')).expect(403)).message).toMatch(/deactivate yourself/);
      await http().post(`/api/v1/people/${users.admin}/offboard`).set(auth('admin')).expect(403);
      await http().post(`/api/v1/people/${users.admin}/offboard`).set(auth('lnd')).expect(403);
      await http().post(`/api/v1/people/${users.auditor}/offboard`).set(auth('lnd')).expect(403);
      expect(errorCode(await http().post(`/api/v1/people/${leaver}/offboard`).set(auth('lnd')).expect(409)).code).toBe('ALREADY_OFFBOARDED');
      expect(errorCode(await http().patch(`/api/v1/people/${users.ravi}`).set(auth('lnd')).send({ managerId: leaver }).expect(422)).code).toBe('MANAGER_INVALID');
      expect(errorCode(await http().put(`/api/v1/people/${leaver}/roles`).set(auth('lnd')).send({ roles: ['MANAGER'] }).expect(409)).code).toBe('PERSON_NOT_ACTIVE');
      // Only the leaver is deactivated, and Admin is still active.
      expect((await db.selectFrom('users').select('status').where('id', '=', users.admin!).executeTakeFirstOrThrow()).status).toBe('ACTIVE');
    });

    it('reactivates with a new temporary password; cancelled assignments stay cancelled', async () => {
      const res = (await http().post(`/api/v1/people/${leaver}/reactivate`).set(auth('lnd')).expect(200)).body as PersonWithPassword;
      expect(res.person).toMatchObject({ status: 'ACTIVE', offboardedAt: null, passwordStatus: 'TEMPORARY' });
      expect(res.temporaryPassword).toBeTruthy();
      expect((await db.selectFrom('assignments').select('status').where('id', '=', assignmentId).executeTakeFirstOrThrow()).status).toBe('CANCELLED');
      const [entry] = await audits('user.reactivate', leaver);
      expect(entry!.details).toMatchObject({ source: 'people_screen', statusBefore: 'OFFBOARDED', statusAfter: 'ACTIVE' });
      expect(JSON.stringify(entry!.details)).not.toContain(res.temporaryPassword);
      await http().post('/api/v1/auth/password-login').send({ email: `kiran@${D}`, password: res.temporaryPassword }).expect(200);
      expect(errorCode(await http().post(`/api/v1/people/${leaver}/reactivate`).set(auth('lnd')).expect(409)).code).toBe('ALREADY_ACTIVE');
    });
  });

  describe('CSV import role column', () => {
    const csv = (...lines: string[]) => Buffer.from(`${['email,full_name,department,role', ...lines].join('\r\n')}\r\n`);
    const preview = (who: string, file: Buffer) => http().post('/api/v1/users/import/preview').set(auth(who)).field('createMissing', 'false').attach('file', file, 'people.csv');

    it('gives roles within the importer’s rights and explains refused rows', async () => {
      const file = csv(`csv.manager@${D},CSV MANAGER,Engineering,MANAGER`, `csv.super@${D},CSV SUPER,Engineering,Super Admin`, `priya@${D},,,manager`, `lnd@${D},,,MANAGER`);
      const body = (await preview('lnd', file).expect(200)).body as PeopleImportPreview;
      expect(body.rows.map((r) => r.action)).toEqual(['NEW', 'ERROR', 'UPDATE', 'ERROR']);
      expect(body.rows[1]!.errors).toEqual(['Only a Super Admin can give the Super Admin role.']);
      expect(body.rows[2]!.changes).toEqual([{ field: 'role', label: 'Roles', from: 'Employee', to: 'Manager, Employee' }]);
      expect(body.rows[3]!.errors).toEqual(['You cannot change your own roles.']);

      const ok = csv(`csv.manager@${D},CSV MANAGER,Engineering,MANAGER`, `priya@${D},,,manager`, `sofia@${D},,,EMPLOYEE`);
      const checked = (await preview('lnd', ok).expect(200)).body as PeopleImportPreview;
      expect(checked.counts).toMatchObject({ new: 1, update: 1, unchanged: 1, error: 0 });
      await http()
        .post('/api/v1/users/import/apply')
        .set(auth('lnd'))
        .field('createMissing', 'false')
        .field('previewToken', checked.previewToken)
        .attach('file', ok, 'people.csv')
        .expect(200);
      const created = await db.selectFrom('users').select('id').where('email', '=', `csv.manager@${D}`).executeTakeFirstOrThrow();
      expect(await roleCodes(created.id)).toEqual(['EMPLOYEE:SELF', 'MANAGER:TENANT']);
      expect(await roleCodes(users.priya!)).toEqual(['EMPLOYEE:SELF', 'MANAGER:TENANT']);
      const grants = await audits('user.role_grant', users.priya!);
      expect(grants[0]!.details).toMatchObject({ source: 'csv_import', role: 'MANAGER', before: ['EMPLOYEE'], after: ['MANAGER', 'EMPLOYEE'] });
      expect(await audits('user.update', users.priya!)).toHaveLength(0);
    });

    it('lets a Super Admin import any role', async () => {
      const file = csv(`csv.auditor@${D},CSV AUDITOR,Operations,AUDITOR`);
      const checked = (await preview('admin', file).expect(200)).body as PeopleImportPreview;
      expect(checked.counts.error).toBe(0);
      await http().post('/api/v1/users/import/apply').set(auth('admin')).field('createMissing', 'false').field('previewToken', checked.previewToken).attach('file', file, 'people.csv').expect(200);
      const created = await db.selectFrom('users').select('id').where('email', '=', `csv.auditor@${D}`).executeTakeFirstOrThrow();
      expect(await roleCodes(created.id)).toEqual(['AUDITOR:TENANT', 'EMPLOYEE:SELF']);
    });
  });
});
