import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { DirectoryPerson, DirectorySyncApplyResult, DirectorySyncOverview, DirectorySyncPreview } from '@skillforge/shared';
import Redis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UnitOfWork } from '../common/unit-of-work';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { directorySettings } from '../modules/directory/directory-settings';
import { DirectorySync, type DirectorySourceRef } from '../modules/directory/directory-sync';
import { DIRECTORY_SOURCE } from '../modules/directory/directory-sync.service';
import { DirectoryError, type DirectorySource } from '../modules/directory/google-directory.client';
import { bootApp, login, resetDatabase, TEST_REDIS_URL, testConfig } from './helpers';

const D = 'skillforge.test';

/** A directory in memory: tests change `people` or make it fail. No network. */
class FakeDirectory implements DirectorySource {
  people: DirectoryPerson[] = [];
  failWith: Error | null = null;
  calls = 0;
  async listPeople(domain: string): Promise<DirectoryPerson[]> {
    this.calls++;
    if (this.failWith) throw this.failWith;
    return this.people.filter((p) => p.email.endsWith(`@${domain}`));
  }
}

/** ADR-027: Google Directory sync, preview then apply, off by default. */
describe('Google Directory sync', () => {
  let db: DB;
  let tenantId: string;
  let users: Record<string, string>;
  let off: NestExpressApplication;
  let app: NestExpressApplication;
  let keyDir: string;
  const fake = new FakeDirectory();
  const tokens: Record<string, string> = {};
  let baseline: DirectoryPerson[];

  const onSettings = (extra: Record<string, string> = {}) => ({
    GOOGLE_DIRECTORY_SYNC: 'true',
    GOOGLE_SERVICE_ACCOUNT_KEY_FILE: join(keyDir, 'key.json'),
    GOOGLE_DIRECTORY_ADMIN_EMAIL: `it.admin@${D}`,
    GOOGLE_HOSTED_DOMAIN: D,
    ...extra,
  });

  beforeAll(async () => {
    ({ db, tenantId, users } = await resetDatabase());
    keyDir = mkdtempSync(join(tmpdir(), 'sf-dir-key-'));
    writeFileSync(join(keyDir, 'key.json'), '{"type":"service_account"}');
    chmodSync(join(keyDir, 'key.json'), 0o600);
    off = await bootApp();
    app = await bootApp(testConfig(onSettings()));
    app.get<DirectorySourceRef>(DIRECTORY_SOURCE).current = fake;
    for (const who of ['admin', 'lnd', 'manager.eng', 'ravi', 'auditor']) tokens[who] = (await login(app, who)).token;
    // Everyone in the demo company, as Google would list them.
    const rows = await db
      .selectFrom('users as u')
      .leftJoin('departments as d', 'd.id', 'u.department_id')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .select(['u.email', 'u.full_name', 'u.job_title', 'd.name as dept', 'm.email as manager'])
      .where('u.tenant_id', '=', tenantId)
      .orderBy('u.email')
      .execute();
    baseline = rows.map((r, i) => ({
      googleId: `g-${i}`,
      email: r.email,
      fullName: r.full_name,
      orgUnitPath: `/${r.dept ?? 'Operations'}`,
      jobTitle: r.job_title,
      managerEmail: r.manager,
      suspended: false,
    }));
  });
  afterAll(async () => {
    await off.close();
    await app.close();
    await db.destroy();
    rmSync(keyDir, { recursive: true, force: true });
  });

  const auth = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const http = (a = app) => request(a.getHttpServer());
  const audits = (action: string) =>
    db.selectFrom('audit_logs').select(['resource_id', 'actor_id', 'details']).where('action', '=', action).orderBy('id').execute();

  it('is off when the settings are missing, and nothing runs', async () => {
    const t = (await login(off, 'admin')).token;
    const body = (await http(off).get('/api/v1/directory-sync').set({ authorization: `Bearer ${t}` }).expect(200)).body as DirectorySyncOverview;
    expect(body.state).toBe('off');
    expect(body.pending).toBeNull();
    const res = await http(off).post('/api/v1/directory-sync/preview').set({ authorization: `Bearer ${t}` }).expect(409);
    expect(res.body.error.code).toBe('DIRECTORY_SYNC_OFF');
    expect(fake.calls).toBe(0);
  });

  it('reports what is missing when turned on without the other settings', () => {
    const s = directorySettings(testConfig({ GOOGLE_DIRECTORY_SYNC: 'true' }));
    expect(s.state).toBe('incomplete');
    expect(s.problems.join(' ')).toMatch(/GOOGLE_SERVICE_ACCOUNT_KEY_FILE.*GOOGLE_DIRECTORY_ADMIN_EMAIL/);
    writeFileSync(join(keyDir, 'open.json'), '{}');
    chmodSync(join(keyDir, 'open.json'), 0o644);
    const open = directorySettings(testConfig(onSettings({ GOOGLE_SERVICE_ACCOUNT_KEY_FILE: join(keyDir, 'open.json') })));
    expect(open.state).toBe('incomplete');
    expect(open.problems.join(' ')).toMatch(/read by every user/);
    expect(directorySettings(testConfig(onSettings({ GOOGLE_SERVICE_ACCOUNT_KEY_FILE: join(keyDir, 'nope.json') }))).problems.join(' ')).toMatch(/cannot be read/);
    expect(() => testConfig({ GOOGLE_SERVICE_ACCOUNT_KEY_FILE: '{"private_key":"x"}' })).toThrow(/path to the key file/);
  });

  it('is only for Super Admins and L&D Admins for the whole company', async () => {
    for (const who of ['manager.eng', 'ravi', 'auditor']) {
      await http().get('/api/v1/directory-sync').set(auth(who)).expect(403);
      await http().post('/api/v1/directory-sync/preview').set(auth(who)).expect(403);
    }
    const body = (await http().get('/api/v1/directory-sync').set(auth('lnd')).expect(200)).body as DirectorySyncOverview;
    expect(body.state).toBe('on');
    expect(body.settings).toMatchObject({ domain: D, offboardMissing: false, autoApply: false, nightlyHourUtc: 2 });
  });

  it('records a failed run with a plain reason', async () => {
    fake.failWith = new DirectoryError('Domain-wide delegation is not granted: test.');
    const res = await http().post('/api/v1/directory-sync/preview').set(auth('admin')).expect(422);
    expect(res.body.error).toMatchObject({ code: 'DIRECTORY_SYNC_FAILED', message: 'Domain-wide delegation is not granted: test.' });
    fake.failWith = null;
    fake.people = [];
    await http().post('/api/v1/directory-sync/preview').set(auth('admin')).expect(422);
    const body = (await http().get('/api/v1/directory-sync').set(auth('admin')).expect(200)).body as DirectorySyncOverview;
    expect(body.runs.slice(0, 2).map((r) => r.status)).toEqual(['FAILED', 'FAILED']);
    expect(body.runs[0]!.error).toMatch(/no active people/);
  });

  it('previews new, updated, skipped and missing people without changing anyone', async () => {
    fake.people = [
      ...baseline.filter((p) => p.email !== `omar@${D}`).map((p) => (p.email === `ravi@${D}` ? { ...p, jobTitle: 'Senior Software Engineer' } : p)),
      { googleId: 'g-new', email: `zoe.hart@${D}`, fullName: 'ZOE HART', orgUnitPath: '/Engineering/Web', jobTitle: 'Web Developer', managerEmail: `manager.eng@${D}`, suspended: false },
      { googleId: 'g-ext', email: `gone.user@${D}`, fullName: 'GONE USER', orgUnitPath: '/Guests', jobTitle: null, managerEmail: null, suspended: false },
    ];
    // A deleted account cannot come back through the sync: that row is skipped, everyone else goes ahead.
    await db.insertInto('users').values({ id: newId(), tenant_id: tenantId, email: `gone.user@${D}`, full_name: 'GONE USER', deleted_at: new Date() }).execute();
    const before = await db.selectFrom('users').select(['id', 'full_name', 'job_title', 'status', 'google_sub']).orderBy('id').execute();
    const p = (await http().post('/api/v1/directory-sync/preview').set(auth('admin')).expect(200)).body as DirectorySyncPreview;
    expect(await db.selectFrom('users').select(['id', 'full_name', 'job_title', 'status', 'google_sub']).orderBy('id').execute()).toEqual(before);
    expect(p.counts).toMatchObject({ new: 1, error: 1, missing: 1, offboard: 0 });
    // Everyone already here gets their Google account linked.
    expect(p.counts.update).toBe(baseline.length - 1);
    const ravi = p.rows.find((r) => r.email === `ravi@${D}`)!;
    expect(ravi.changes.map((c) => c.field)).toEqual(['jobTitle', 'googleAccount']);
    expect(p.rows.find((r) => r.email === `gone.user@${D}`)!.errors[0]).toMatch(/deleted account/);
    expect(p.leavers).toEqual([{ userId: users.omar, email: `omar@${D}`, fullName: 'OMAR FARUK', reason: 'NOT_IN_DIRECTORY', action: 'LIST_ONLY' }]);
    expect(p.unlinkedOrgUnits.map((u) => u.orgUnitPath)).toContain('/Engineering/Web');
    const [audit] = await audits('directory_sync.preview').then((a) => a.filter((x) => x.resource_id === p.runId));
    expect(audit!.details).toMatchObject({ trigger: 'MANUAL', counts: { new: 1 } });
    // The overview shows the same preview while it can be applied.
    const o = (await http().get('/api/v1/directory-sync').set(auth('admin')).expect(200)).body as DirectorySyncOverview;
    expect(o.pending?.runId).toBe(p.runId);
    expect(o.pending?.previewToken).toBe(p.previewToken);
  });

  it('links an org unit to a department, which changes the preview, and refuses a stale token', async () => {
    const p = (await http().get('/api/v1/directory-sync').set(auth('admin')).expect(200)).body as DirectorySyncOverview;
    const eng = p.departments.find((d) => d.name === 'Engineering')!;
    const depts = (await http().put('/api/v1/directory-sync/org-units').set(auth('admin')).send({ orgUnitPath: '/Engineering', departmentId: eng.id }).expect(200)).body;
    expect(depts.find((d: { id: string }) => d.id === eng.id).orgUnitPath).toBe('/Engineering');
    expect((await audits('department.link_org_unit')).at(-1)!.details).toMatchObject({ orgUnitPath: '/Engineering', departmentId: eng.id });
    const stale = await http().post('/api/v1/directory-sync/apply').set(auth('admin')).send({ runId: p.pending!.runId, previewToken: p.pending!.previewToken }).expect(409);
    expect(stale.body.error.code).toBe('DIRECTORY_SYNC_CHANGED');
    const now = (await http().get('/api/v1/directory-sync').set(auth('admin')).expect(200)).body as DirectorySyncOverview;
    expect(now.pending!.rows.find((r) => r.email === `zoe.hart@${D}`)!.changes.find((c) => c.field === 'department')?.to).toBe('Engineering');
    expect(now.pending!.unlinkedOrgUnits.map((u) => u.orgUnitPath)).not.toContain('/Engineering/Web');
  });

  it('applies: adds employees, updates details, links Google accounts, audits each person, keeps leavers when offboarding is off', async () => {
    const o = (await http().get('/api/v1/directory-sync').set(auth('lnd')).expect(200)).body as DirectorySyncOverview;
    const raviBefore = await db.selectFrom('users').select(['password_hash', 'status']).where('id', '=', users.ravi!).executeTakeFirstOrThrow();
    const result = (await http().post('/api/v1/directory-sync/apply').set(auth('lnd')).send({ runId: o.pending!.runId, previewToken: o.pending!.previewToken }).expect(200))
      .body as DirectorySyncApplyResult;
    expect(result).toEqual({ runId: o.pending!.runId, created: 1, updated: baseline.length - 1, offboarded: 0, skipped: 1 });

    const zoe = await db
      .selectFrom('users as u')
      .innerJoin('departments as d', 'd.id', 'u.department_id')
      .innerJoin('users as m', 'm.id', 'u.manager_id')
      .select(['u.id', 'u.full_name', 'u.job_title', 'u.google_sub', 'u.status', 'u.password_hash', 'd.name as dept', 'm.email as manager'])
      .where('u.email', '=', `zoe.hart@${D}`)
      .executeTakeFirstOrThrow();
    expect(zoe).toMatchObject({ full_name: 'ZOE HART', job_title: 'Web Developer', google_sub: 'g-new', status: 'ACTIVE', password_hash: null, dept: 'Engineering', manager: `manager.eng@${D}` });
    const roles = await db.selectFrom('user_roles as ur').innerJoin('roles as r', 'r.id', 'ur.role_id').select(['r.code', 'ur.scope_type']).where('ur.user_id', '=', zoe.id).execute();
    expect(roles).toEqual([{ code: 'EMPLOYEE', scope_type: 'SELF' }]);

    const ravi = await db.selectFrom('users').select(['job_title', 'google_sub', 'password_hash', 'status']).where('id', '=', users.ravi!).executeTakeFirstOrThrow();
    expect(ravi).toMatchObject({ job_title: 'Senior Software Engineer', password_hash: raviBefore.password_hash, status: raviBefore.status });
    expect(ravi.google_sub).toMatch(/^g-/);
    expect((await db.selectFrom('users').select('status').where('id', '=', users.omar!).executeTakeFirstOrThrow()).status).toBe('ACTIVE');
    expect((await db.selectFrom('users').select('deleted_at').where('email', '=', `gone.user@${D}`).executeTakeFirstOrThrow()).deleted_at).not.toBeNull();

    const created = (await audits('user.create')).filter((a) => a.resource_id === zoe.id);
    expect(created[0]!.details).toMatchObject({ syncRunId: result.runId, source: 'google_directory', fields: { email: `zoe.hart@${D}`, googleAccountLinked: true } });
    const updated = (await audits('user.update')).filter((a) => (a.details as { syncRunId?: string }).syncRunId === result.runId);
    expect(updated).toHaveLength(baseline.length - 1);
    expect(updated.find((a) => a.resource_id === users.ravi)!.details).toMatchObject({ changes: { jobTitle: { from: 'Software Engineer', to: 'Senior Software Engineer' } } });
    const summary = (await audits('user.directory_sync')).at(-1)!;
    expect(summary).toMatchObject({ resource_id: result.runId, actor_id: users.lnd });
    expect(JSON.stringify(summary.details)).not.toContain('@');

    const after = (await http().get('/api/v1/directory-sync').set(auth('lnd')).expect(200)).body as DirectorySyncOverview;
    expect(after.pending).toBeNull();
    expect(after.runs[0]).toMatchObject({ id: result.runId, status: 'APPLIED', appliedBy: 'HELENA BROOKS' });
    const run = await db.selectFrom('directory_sync_runs').select('snapshot').where('id', '=', result.runId).executeTakeFirstOrThrow();
    expect(run.snapshot).toBeNull();
    // Applying again is refused.
    await http().post('/api/v1/directory-sync/apply').set(auth('lnd')).send({ runId: o.pending!.runId, previewToken: o.pending!.previewToken }).expect(409);
  });

  it('offboards people missing from the directory only when that setting is on, never a Super Admin', async () => {
    const offboarding = await bootApp(testConfig(onSettings({ GOOGLE_DIRECTORY_OFFBOARD_MISSING: 'true' })));
    try {
      offboarding.get<DirectorySourceRef>(DIRECTORY_SOURCE).current = fake;
      fake.people = fake.people.filter((p) => p.email !== `admin@${D}`).map((p) => (p.email === `nina@${D}` ? { ...p, suspended: true } : p));
      const t = { authorization: `Bearer ${(await login(offboarding, 'lnd')).token}` };
      // Omar is signed in and has an open assignment: both end with the offboarding (ADR-030).
      await login(offboarding, 'omar');
      const bundle = await db.selectFrom('bundles').select('id').where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
      const assignmentId = newId();
      await db
        .insertInto('assignments')
        .values({ id: assignmentId, tenant_id: tenantId, assignee_id: users.omar!, assigned_by_id: users.lnd!, bundle_id: bundle.id, reason: 'BENCH' })
        .execute();
      const redis = new Redis(TEST_REDIS_URL);
      const sessionKey = `sftest:rtu:${users.omar}`;
      expect(await redis.exists(sessionKey)).toBe(1);
      const p = (await http(offboarding).post('/api/v1/directory-sync/preview').set(t).expect(200)).body as DirectorySyncPreview;
      expect(p.leavers.map((l) => [l.email, l.reason, l.action])).toEqual([
        [`admin@${D}`, 'NOT_IN_DIRECTORY', 'PROTECTED'],
        [`nina@${D}`, 'SUSPENDED_IN_GOOGLE', 'OFFBOARD'],
        [`omar@${D}`, 'NOT_IN_DIRECTORY', 'OFFBOARD'],
      ]);
      const r = (await http(offboarding).post('/api/v1/directory-sync/apply').set(t).send({ runId: p.runId, previewToken: p.previewToken }).expect(200)).body as DirectorySyncApplyResult;
      expect(r.offboarded).toBe(2);
      const statuses = await db.selectFrom('users').select(['email', 'status']).where('email', 'in', [`admin@${D}`, `nina@${D}`, `omar@${D}`]).orderBy('email').execute();
      expect(statuses.map((s) => s.status)).toEqual(['ACTIVE', 'OFFBOARDED', 'OFFBOARDED']);
      const off = (await audits('user.offboard')).filter((a) => (a.details as { syncRunId: string }).syncRunId === r.runId);
      expect(off.map((a) => a.resource_id).sort()).toEqual([users.nina, users.omar].sort());
      expect(off[0]!.details).toMatchObject({ source: 'google_directory', statusBefore: 'ACTIVE', statusAfter: 'OFFBOARDED' });
      // Same steps as Deactivate on the People screen: sessions end, open assignments are cancelled.
      expect(await redis.exists(sessionKey)).toBe(0);
      redis.disconnect();
      const a = await db.selectFrom('assignments').select(['status', 'cancel_reason', 'cancelled_at']).where('id', '=', assignmentId).executeTakeFirstOrThrow();
      expect(a).toMatchObject({ status: 'CANCELLED', cancel_reason: 'Person left' });
      expect(a.cancelled_at).not.toBeNull();
      // An offboarded person cannot sign in any more.
      await http(offboarding).post('/api/v1/auth/dev-login').send({ email: `omar@${D}` }).expect((res) => expect(res.status).toBeGreaterThanOrEqual(400));
    } finally {
      await offboarding.close();
    }
  });

  it('nightly: prepares a preview once a day; applies it only with automatic apply on', async () => {
    const uow = app.get(UnitOfWork);
    const source = { current: fake };
    fake.people = [...fake.people, { googleId: 'g-night', email: `night.owl@${D}`, fullName: 'NIGHT OWL', orgUnitPath: '/Engineering', jobTitle: null, managerEmail: null, suspended: false }];
    const previewOnly = new DirectorySync(db, uow, directorySettings(testConfig(onSettings({ GOOGLE_DIRECTORY_SYNC_HOUR_UTC: '0' }))), source);
    const [first] = await previewOnly.nightly();
    expect(first).toMatchObject({ tenantId, applied: false, error: null });
    expect(await previewOnly.nightly()).toEqual([]);
    expect(await db.selectFrom('users').select('id').where('email', '=', `night.owl@${D}`).executeTakeFirst()).toBeUndefined();
    expect((await audits('directory_sync.preview')).at(-1)!.actor_id).toBeNull();

    await db.deleteFrom('directory_sync_runs').where('trigger_type', '=', 'NIGHTLY').execute();
    const auto = new DirectorySync(db, uow, directorySettings(testConfig(onSettings({ GOOGLE_DIRECTORY_SYNC_HOUR_UTC: '0', GOOGLE_DIRECTORY_AUTO_APPLY: 'true' }))), source);
    const [second] = await auto.nightly();
    expect(second).toMatchObject({ applied: true, error: null });
    expect(await db.selectFrom('users').select('id').where('email', '=', `night.owl@${D}`).executeTakeFirst()).toBeDefined();
  });
});
