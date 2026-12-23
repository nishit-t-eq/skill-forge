import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { PeopleImportApplyResult, PeopleImportPreview } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { todayInZone } from '../common/company-time';
import { bootApp, login, resetDatabase } from './helpers';

const todayUtc = () => todayInZone('Asia/Kolkata'); // the company date (ADR-030)

const HEADER = 'email,full_name,employee_code,job_title,tech_stack,department,manager_email,weekly_capacity_hours';

/** ADR-020: people import from a CSV file, preview then apply. */
describe('people import from a CSV file', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  let tokens: Record<string, string>;

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    tokens = {};
    for (const who of ['admin', 'lnd', 'manager.eng', 'ravi', 'auditor']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const auth = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const csv = (...lines: string[]) => Buffer.from(`${[HEADER, ...lines].join('\r\n')}\r\n`);
  const preview = (who: string, file: Buffer, createMissing = false, name = 'people.csv') =>
    http().post('/api/v1/users/import/preview').set(auth(who)).field('createMissing', String(createMissing)).attach('file', file, name);
  const apply = (who: string, file: Buffer, previewToken: string, createMissing = false) =>
    http()
      .post('/api/v1/users/import/apply')
      .set(auth(who))
      .field('createMissing', String(createMissing))
      .field('previewToken', previewToken)
      .attach('file', file, 'people.csv');
  const userCount = async () => Number((await db.selectFrom('users').select((eb) => eb.fn.countAll().as('n')).executeTakeFirstOrThrow()).n);

  it('is only for Super Admins and L&D Admins', async () => {
    const file = csv('new.one@skillforge.test,NEW ONE,,,,,,');
    for (const who of ['manager.eng', 'ravi', 'auditor']) await preview(who, file).expect(403);
    await preview('lnd', file).expect(200);
  });

  it('previews the sample file in docs/samples cleanly against the demo data', async () => {
    const sample = readFileSync(join(__dirname, '../../../../docs/samples/people-import-sample.csv'));
    const body = (await preview('admin', sample, false, 'people-import-sample.csv').expect(200)).body as PeopleImportPreview;
    expect(body.counts).toEqual({ total: 5, new: 3, update: 1, unchanged: 1, error: 0 });
    expect(body.rows[2]!.changes.find((c) => c.field === 'jobTitle')?.to).toBe('Sales Executive, Enterprise');
  });

  it('previews new, updated, unchanged and error rows without saving anything', async () => {
    const before = await userCount();
    const file = csv(
      'zara.ahmed@skillforge.test,ZARA AHMED,E301,QA Engineer,Engineering,Engineering,manager.eng@skillforge.test,40',
      'RAVI@skillforge.test,,,Senior Software Engineer,,,,',
      'priya@skillforge.test,PRIYA MEHRA DESAI,E102,,,,,',
      'someone@elsewhere.example,SOMEONE,,,,,,',
    );
    const res = await preview('admin', file).expect(200);
    const body = res.body as PeopleImportPreview;
    expect(body.counts).toEqual({ total: 4, new: 1, update: 1, unchanged: 1, error: 1 });
    expect(body.rows.map((r) => r.action)).toEqual(['NEW', 'UPDATE', 'UNCHANGED', 'ERROR']);
    expect(body.rows[1]!.changes).toEqual([{ field: 'jobTitle', label: 'Job title', from: 'Software Engineer', to: 'Senior Software Engineer' }]);
    expect(body.rows[3]!.errors[0]).toMatch(/must end in @skillforge.test/);
    expect(body.previewToken).toMatch(/^[0-9a-f]{64}$/);
    expect(await userCount()).toBe(before);
    expect(body.rows[0]).not.toHaveProperty('write');
  });

  it('refuses to apply a file that still has errors', async () => {
    const file = csv('someone@elsewhere.example,SOMEONE,,,,,,');
    const { previewToken } = (await preview('admin', file).expect(200)).body as PeopleImportPreview;
    const res = await apply('admin', file, previewToken).expect(422);
    expect(res.body.error.code).toBe('IMPORT_HAS_ERRORS');
  });

  it('applies the preview in one go: new people as employees, managers, new departments and stacks, working hours', async () => {
    const file = csv(
      'zara.ahmed@skillforge.test,ZARA AHMED,E301,QA Engineer,Quality,Quality Assurance,leo.park@skillforge.test,30',
      'leo.park@skillforge.test,LEO PARK,E302,QA Lead,Quality,Quality Assurance,manager.eng@skillforge.test,',
      'ravi@skillforge.test,,,Senior Software Engineer,,,leo.park@skillforge.test,20',
      'kiran@skillforge.test,KIRAN JOSHI,E104,,,,,',
    );
    const refused = (await preview('admin', file).expect(200)).body as PeopleImportPreview;
    expect(refused.counts.error).toBe(2);
    expect(refused.rows[0]!.errors.join(' ')).toMatch(/Create missing departments and stacks/);

    const ok = (await preview('admin', file, true).expect(200)).body as PeopleImportPreview;
    expect(ok.counts).toEqual({ total: 4, new: 2, update: 1, unchanged: 1, error: 0 });
    expect(ok.newDepartments).toEqual(['Quality Assurance']);
    expect(ok.newStacks).toEqual(['Quality']);

    const ravi = await db.selectFrom('users').select(['password_hash', 'google_sub', 'status']).where('id', '=', users.ravi!).executeTakeFirstOrThrow();
    const result = (await apply('admin', file, ok.previewToken, true).expect(200)).body as PeopleImportApplyResult;
    expect(result).toEqual({ fileName: 'people.csv', created: 2, updated: 1, unchanged: 1, departmentsCreated: ['Quality Assurance'], stacksCreated: ['Quality'] });

    const zara = await db
      .selectFrom('users as u')
      .innerJoin('departments as d', 'd.id', 'u.department_id')
      .innerJoin('users as m', 'm.id', 'u.manager_id')
      .select(['u.id', 'u.full_name', 'u.employee_code', 'u.tech_stack', 'u.status', 'u.password_hash', 'u.google_sub', 'd.name as dept', 'm.email as manager'])
      .where('u.email', '=', 'zara.ahmed@skillforge.test')
      .executeTakeFirstOrThrow();
    expect(zara).toMatchObject({ full_name: 'ZARA AHMED', employee_code: 'E301', tech_stack: 'Quality', status: 'ACTIVE', password_hash: null, google_sub: null, dept: 'Quality Assurance', manager: 'leo.park@skillforge.test' });
    const roles = await db.selectFrom('user_roles as ur').innerJoin('roles as r', 'r.id', 'ur.role_id').select(['r.code', 'ur.scope_type']).where('ur.user_id', '=', zara.id).execute();
    expect(roles).toEqual([{ code: 'EMPLOYEE', scope_type: 'SELF' }]);
    const zaraWeek = await db.selectFrom('work_patterns').select(['effective_from', 'mon_hours', 'fri_hours']).where('user_id', '=', zara.id).execute();
    expect(zaraWeek.map((p) => ({ ...p, mon_hours: Number(p.mon_hours), fri_hours: Number(p.fri_hours) }))).toEqual([{ effective_from: todayUtc(), mon_hours: 6, fri_hours: 6 }]);

    // Ravi: new title, new manager, 20 hours a week; status, password and Google account untouched.
    const raviAfter = await db
      .selectFrom('users as u')
      .innerJoin('users as m', 'm.id', 'u.manager_id')
      .select(['u.job_title', 'm.email as manager', 'u.password_hash', 'u.google_sub', 'u.status'])
      .where('u.id', '=', users.ravi!)
      .executeTakeFirstOrThrow();
    expect(raviAfter).toEqual({ job_title: 'Senior Software Engineer', manager: 'leo.park@skillforge.test', ...ravi });
    const raviRoles = await db.selectFrom('user_roles').select('id').where('user_id', '=', users.ravi!).execute();
    expect(raviRoles).toHaveLength(1);

    // One summary audit entry with counts and the file name only, plus the usual working-hours entries.
    const audits = await db.selectFrom('audit_logs').select(['action', 'details', 'actor_id']).where('tenant_id', '=', tenantId).where('action', '=', 'user.import').execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_id).toBe(users.admin);
    const summary = audits[0]!.details as Record<string, unknown>;
    const importId = summary.importId as string;
    expect(summary).toEqual({ importId, fileName: 'people.csv', rows: 4, created: 2, updated: 1, unchanged: 1, departmentsCreated: 1, stacksCreated: 1 });
    expect(JSON.stringify(summary)).not.toContain('@');

    // One entry per person, linked to the summary by importId; nothing for the unchanged row.
    const perPerson = await db
      .selectFrom('audit_logs')
      .select(['action', 'resource_type', 'resource_id', 'details', 'actor_id'])
      .where('tenant_id', '=', tenantId)
      .where('action', 'in', ['user.create', 'user.update'])
      .execute();
    expect(perPerson).toHaveLength(3);
    expect(perPerson.every((a) => (a.details as { importId: string }).importId === importId && a.actor_id === users.admin && a.resource_type === 'user')).toBe(true);
    const leoId = (await db.selectFrom('users').select('id').where('email', '=', 'leo.park@skillforge.test').executeTakeFirstOrThrow()).id;
    expect(perPerson.find((a) => a.resource_id === zara.id)).toMatchObject({
      action: 'user.create',
      details: {
        fields: {
          email: 'zara.ahmed@skillforge.test',
          fullName: 'ZARA AHMED',
          employeeCode: 'E301',
          jobTitle: 'QA Engineer',
          techStack: 'Quality',
          department: 'Quality Assurance',
          manager: 'leo.park@skillforge.test',
          weeklyHours: 30,
        },
      },
    });
    expect(perPerson.find((a) => a.resource_id === leoId)).toMatchObject({ action: 'user.create', details: { fields: { weeklyHours: 40, manager: 'manager.eng@skillforge.test' } } });
    expect(perPerson.find((a) => a.resource_id === users.ravi)).toMatchObject({
      action: 'user.update',
      details: {
        changes: {
          jobTitle: { from: 'Software Engineer', to: 'Senior Software Engineer' },
          manager: { from: 'manager.eng@skillforge.test', to: 'leo.park@skillforge.test' },
          workHours: { from: [8, 8, 8, 8, 8], to: [4, 4, 4, 4, 4] },
        },
      },
    });
    expect(Object.keys((perPerson.find((a) => a.resource_id === users.ravi)!.details as { changes: object }).changes).sort()).toEqual(['jobTitle', 'manager', 'workHours']);
    const patternAudits = await db.selectFrom('audit_logs').select('resource_id').where('action', '=', 'work_pattern.set').execute();
    expect(patternAudits.map((a) => a.resource_id)).toEqual(expect.arrayContaining([zara.id, users.ravi]));

    // The same file again changes nothing.
    const again = (await preview('admin', file, true).expect(200)).body as PeopleImportPreview;
    expect(again.counts).toMatchObject({ new: 0, update: 0, unchanged: 4, error: 0 });
  });

  it('refuses to apply when something changed since the preview, and saves nothing', async () => {
    const file = csv('omar@skillforge.test,,,Platform Engineer,,,,', 'mia.lopez@skillforge.test,MIA LOPEZ,,,,,,');
    const { previewToken } = (await preview('lnd', file).expect(200)).body as PeopleImportPreview;
    await db.updateTable('users').set({ job_title: 'Site Reliability Engineer' }).where('id', '=', users.omar!).execute();
    const before = await userCount();
    const res = await apply('lnd', file, previewToken).expect(409);
    expect(res.body.error.code).toBe('IMPORT_CHANGED');
    expect(await userCount()).toBe(before);
    const omar = await db.selectFrom('users').select('job_title').where('id', '=', users.omar!).executeTakeFirstOrThrow();
    expect(omar.job_title).toBe('Site Reliability Engineer');
  });

  it('refuses a changed option or a made-up token', async () => {
    const file = csv('mia.lopez@skillforge.test,MIA LOPEZ,,,,,,');
    const { previewToken } = (await preview('admin', file).expect(200)).body as PeopleImportPreview;
    await apply('admin', file, previewToken, true).expect(409);
    await apply('admin', file, 'f'.repeat(64)).expect(409);
    await http().post('/api/v1/users/import/apply').set(auth('admin')).attach('file', file, 'people.csv').expect(400);
  });

  it('explains files it cannot read', async () => {
    const big = Buffer.alloc(1024 * 1024 + 10, 'a');
    expect((await preview('admin', big).expect(422)).body.error.message).toMatch(/larger than 1 MB/);
    expect((await preview('admin', Buffer.from([0x65, 0x6d, 0xff, 0xfe, 0x0a])).expect(422)).body.error.code).toBe('NOT_UTF8');
    expect((await preview('admin', Buffer.from('name\nJane\n')).expect(422)).body.error.message).toMatch(/must be "email"/);
    await http().post('/api/v1/users/import/preview').set(auth('admin')).send({}).expect(400);
  });

  it('accepts a byte order mark, quotes and Windows line endings, and warns about unknown columns', async () => {
    const text = `\uFEFFEmail,Full Name,Notes\r\n"noah.kim@skillforge.test","KIM, NOAH","likes ""tea"""\r\n`;
    const body = (await preview('admin', Buffer.from(text, 'utf8')).expect(200)).body as PeopleImportPreview;
    expect(body.rows[0]).toMatchObject({ action: 'NEW', fullName: 'KIM, NOAH', email: 'noah.kim@skillforge.test' });
    expect(body.fileWarnings).toEqual(['The column "Notes" is not used and was ignored.']);
  });
});
