import { EmailNotifier } from '../modules/notifications/email-notifier';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { hashPassword } from '../modules/iam/password-hash';
import { TRACKER_UNAVAILABLE } from '../modules/iam/password.service';
import { AuthService } from '../modules/iam/auth.service';
import type { TrackerSyncOverview } from '@skillforge/shared';
import { newId } from '../db/ids';
import { DEMO_DOMAIN } from '../seed/demo-seed';
import { FAKE_TRACKER_KEY, startFakeTracker } from './fake-tracker';
import { bootApp, login, resetDatabase, testConfig } from './helpers';

/** Sign-in with the resource tracker password (ADR-034), against a fake tracker. All passwords are made up. */
const at = (local: string) => `${local}@${DEMO_DOMAIN}`;
const RAVI = 'Tracker-Ravi-Password-7';
const NINA = 'Tracker-Nina-Password-8';
const OMAR = 'Tracker-Omar-Password-9';
const GHOST = 'Tracker-Ghost-Password-1';
const ADMIN_LOCAL = 'Admin-Local-Breakglass-2';
const LND_LOCAL = 'Lnd-Local-Password-3';
const SECRETS = [RAVI, NINA, OMAR, GHOST, ADMIN_LOCAL, LND_LOCAL, 'wrong-guess-'];

describe('sign-in with the resource tracker password (ADR-034)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  let tracker: Awaited<ReturnType<typeof startFakeTracker>>;
  const logs: string[] = [];
  const tokens: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const signIn = (email: string, password: string) => http().post('/api/v1/auth/password-login').send({ email, password });
  const audits = (action: string) => db.selectFrom('audit_logs').select(['action', 'details', 'resource_id']).where('action', '=', action).execute();

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    tracker = await startFakeTracker();
    app = await bootApp(
      testConfig({
        TRACKER_SIGN_IN: 'on',
        TRACKER_BASE_URL: tracker.baseUrl,
        TRACKER_API_KEY: FAKE_TRACKER_KEY,
        TRACKER_EMAIL_DOMAIN: DEMO_DOMAIN,
        TRACKER_SIGN_IN_TIMEOUT_MS: '500',
      }),
      { logSink: (line) => logs.push(line) },
    );
    tracker.state.accounts.set(at('ravi'), { password: RAVI });
    tracker.state.accounts.set(at('nina'), { password: NINA, active: false });
    tracker.state.accounts.set(at('omar'), { password: OMAR, mustChange: true });
    tracker.state.accounts.set(at('ghost'), { password: GHOST });
    tracker.state.accounts.set(at('sofia'), { password: 'Tracker-Sofia-4' });
    await db.updateTable('users').set({ password_hash: await hashPassword(ADMIN_LOCAL) }).where('id', '=', users.admin!).execute();
    await db.updateTable('users').set({ password_hash: await hashPassword(LND_LOCAL) }).where('id', '=', users.lnd!).execute();
    for (const who of ['admin', 'lnd', 'ravi']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await tracker.close();
    await db.destroy();
  });
  beforeEach(() => {
    tracker.state.mode = 'ok';
    tracker.state.passwordMode = null;
  });

  it('tells the sign-in screen which password to use', async () => {
    expect((await http().get('/api/v1/auth/config').expect(200)).body.trackerSignIn).toEqual({ emailDomain: DEMO_DOMAIN });
  });

  it('signs in with the tracker password, sent once, server to server', async () => {
    const before = tracker.passwordCalls().length;
    const res = await signIn(at('ravi'), RAVI).expect(200);
    expect(res.body.accessToken).toBeTruthy();
    const calls = tracker.passwordCalls().slice(before);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.body)).toEqual({ email: at('ravi'), password: RAVI });
    expect(calls[0]!.headers['x-integration-key']).toBe(FAKE_TRACKER_KEY);
    expect((await audits('auth.login.tracker')).map((a) => a.resource_id)).toContain(users.ravi);
    // Nothing of the tracker password is kept.
    const ravi = await db.selectFrom('users').select(['password_hash']).where('id', '=', users.ravi!).executeTakeFirstOrThrow();
    expect(ravi.password_hash).toBeNull();
  });

  it('gives the same answer for a wrong password and an unknown email, and locks after five wrong ones', async () => {
    const wrong = await signIn(at('ravi'), 'wrong-guess-1').expect(401);
    const unknown = await signIn(at('nobody'), 'wrong-guess-1').expect(401);
    expect({ code: wrong.body.error.code, message: wrong.body.error.message }).toEqual({ code: unknown.body.error.code, message: unknown.body.error.message });
    expect(wrong.body.error.message).toBe('The email or password is wrong.');
    for (let i = 2; i <= 4; i++) await signIn(at('ravi'), `wrong-guess-${i}`).expect(401);
    const locked = await signIn(at('ravi'), 'wrong-guess-5').expect(423);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
    // While locked, the tracker is not asked, even with the right password.
    const before = tracker.passwordCalls().length;
    await signIn(at('ravi'), RAVI).expect(423);
    expect(tracker.passwordCalls().length).toBe(before);
    expect((await audits('auth.sign_in_failed')).some((a) => (a.details as { method?: string }).method === 'tracker')).toBe(true);
    await db.updateTable('users').set({ locked_until: null, failed_sign_ins: 0 }).where('id', '=', users.ravi!).execute();
  });

  it('refuses people the tracker marks inactive or who must change their password, and people with no SkillForge account', async () => {
    expect((await signIn(at('nina'), NINA).expect(401)).body.error.code).toBe('ACCOUNT_INACTIVE');
    expect((await signIn(at('omar'), OMAR).expect(401)).body.error).toMatchObject({ code: 'TRACKER_MUST_CHANGE', message: 'Choose a new password in the resource tracker first, then sign in here.' });
    expect((await signIn(at('ghost'), GHOST).expect(401)).body.error.code).toBe('NO_SKILLFORGE_ACCOUNT');
  });

  it("keeps SkillForge's own status: an offboarded person cannot sign in with a right tracker password", async () => {
    await db.updateTable('users').set({ status: 'OFFBOARDED' }).where('id', '=', users.sofia!).execute();
    expect((await signIn(at('sofia'), 'Tracker-Sofia-4').expect(401)).body.error.code).toBe('ACCOUNT_INACTIVE');
    await db.updateTable('users').set({ status: 'ACTIVE' }).where('id', '=', users.sofia!).execute();
  });

  it('says clearly when the tracker is down or slow, and does not count it as a wrong password', async () => {
    for (const mode of ['down', 'slow', 'hang-up', 'wrong-shape'] as const) {
      tracker.state.passwordMode = mode;
      tracker.state.delayMs = 1500;
      const res = await signIn(at('ravi'), RAVI).expect(503);
      expect(res.body.error).toMatchObject({ code: 'TRACKER_UNAVAILABLE', message: TRACKER_UNAVAILABLE });
    }
    const ravi = await db.selectFrom('users').select('failed_sign_ins').where('id', '=', users.ravi!).executeTakeFirstOrThrow();
    expect(ravi.failed_sign_ins).toBe(0);
  });

  it("passes on the tracker's per-email limit, but treats its per-key limit as unreachable (review M6)", async () => {
    tracker.state.passwordMode = 'email-limited';
    expect((await signIn(at('ravi'), RAVI).expect(429)).body.error).toMatchObject({ code: 'TOO_MANY_ATTEMPTS', message: 'Too many sign-in attempts. Try again in 10 minutes.' });
    // A per-email limit is someone guessing this person's password: no break-glass, even for a Super Admin.
    await signIn(at('admin'), ADMIN_LOCAL).expect(429);
    // The per-key limit (a few addresses used up the key's allowance) blocks nobody's password, and Super Admins
    // keep break-glass.
    tracker.state.passwordMode = 'rate-limited';
    expect((await signIn(at('ravi'), RAVI).expect(503)).body.error.code).toBe('TRACKER_UNAVAILABLE');
    await signIn(at('admin'), ADMIN_LOCAL).expect(200);
    await db.updateTable('users').set({ failed_sign_ins: 0 }).where('id', '=', users.admin!).execute();
  });

  it('locks an unknown address after five wrong tries without asking the tracker again (review M6)', async () => {
    for (let i = 1; i <= 5; i++) await signIn(at('nobody.else'), `wrong-guess-${i}`).expect(401);
    const before = tracker.passwordCalls().length;
    expect((await signIn(at('nobody.else'), 'wrong-guess-6').expect(423)).body.error.code).toBe('ACCOUNT_LOCKED');
    expect(tracker.passwordCalls().length).toBe(before);
  });

  it('treats a 400 from the tracker as a refusal, never as an outage (review L2)', async () => {
    tracker.state.passwordMode = 'bad-request';
    expect((await signIn(at('admin'), ADMIN_LOCAL).expect(401)).body.error.code).toBe('WRONG_CREDENTIALS');
    expect(logs.some((l) => l.includes('malformed (400)'))).toBe(true);
  });

  it('lets a Super Admin in with the SkillForge password only while the tracker cannot be reached (break-glass)', async () => {
    // Tracker up: the tracker decides; the local password is not a way in.
    await signIn(at('admin'), ADMIN_LOCAL).expect(401);
    await db.updateTable('users').set({ failed_sign_ins: 0 }).where('id', '=', users.admin!).execute();
    tracker.state.passwordMode = 'down';
    const breakGlassBefore = (await audits('auth.login.break_glass')).length;
    await signIn(at('admin'), ADMIN_LOCAL).expect(200);
    const entries = await audits('auth.login.break_glass');
    expect(entries).toHaveLength(breakGlassBefore + 1);
    expect(entries.at(-1)!.details).toMatchObject({ breakGlass: true, trackerError: 'unavailable' });
    expect(logs.some((l) => l.includes('Break-glass sign-in by Super Admin'))).toBe(true);
    // Every active Super Admin gets one email, even with training emails turned off; a replayed event sends no second one.
    await db.updateTable('users').set({ email_notifications: 0 }).where('id', '=', users.admin!).execute();
    const event = await db.selectFrom('domain_events').selectAll().where('event_type', '=', 'auth.break_glass_used').orderBy('id', 'desc').executeTakeFirstOrThrow();
    const notifier = new EmailNotifier(db, { enabled: true, appBaseUrl: 'https://skillforge.skillforge.test', maxPerMinute: 20, secrets: [] }, { send: async () => undefined });
    await notifier.handleEvent(event);
    await notifier.handleEvent(event);
    const mails = await db.selectFrom('email_notifications').select(['user_id', 'status', 'data']).where('template', '=', 'BREAK_GLASS_USED').execute();
    expect(mails.find((m) => m.user_id === users.admin)).toMatchObject({ status: 'PENDING', data: { ownAccount: true } });
    expect(new Set(mails.map((m) => m.user_id)).size).toBe(mails.length);
    expect(JSON.stringify(mails)).not.toContain(ADMIN_LOCAL);
    await db.updateTable('users').set({ email_notifications: 1 }).where('id', '=', users.admin!).execute();
    // A wrong local password still counts toward the lockout, but answers like everyone else (review L1).
    const wrong = await signIn(at('admin'), 'wrong-guess-local').expect(503);
    const other = await signIn(at('lnd'), LND_LOCAL).expect(503);
    expect(wrong.body.error).toEqual({ ...other.body.error, requestId: wrong.body.error.requestId });
    const admin = await db.selectFrom('users').select('failed_sign_ins').where('id', '=', users.admin!).executeTakeFirstOrThrow();
    expect(admin.failed_sign_ins).toBe(1);
    await db.updateTable('users').set({ failed_sign_ins: 0 }).where('id', '=', users.admin!).execute();
  });

  it('never lets a Super Admin marked inactive in the tracker in, not even during an outage (review H1)', async () => {
    await db.updateTable('users').set({ tracker_inactive_since: new Date() }).where('id', '=', users.admin!).execute();
    try {
      tracker.state.passwordMode = 'down';
      expect((await signIn(at('admin'), ADMIN_LOCAL).expect(503)).body.error.code).toBe('TRACKER_UNAVAILABLE');
      // Nor with a temporary password from another Super Admin.
      await db.updateTable('users').set({ password_temporary: 1, password_expires_at: new Date(Date.now() + 3600_000) }).where('id', '=', users.admin!).execute();
      tracker.state.passwordMode = null;
      tracker.state.accounts.set(at('admin'), { password: 'Tracker-Admin-Gone-5', active: false });
      expect((await signIn(at('admin'), ADMIN_LOCAL).expect(401)).body.error.code).toBe('WRONG_CREDENTIALS');
    } finally {
      tracker.state.accounts.delete(at('admin'));
      await db.updateTable('users').set({ tracker_inactive_since: null, password_temporary: 0, password_expires_at: null, failed_sign_ins: 0 }).where('id', '=', users.admin!).execute();
    }
  });

  it('ends a session at renewal once the person is marked inactive in the tracker, but not a local account (review H2)', async () => {
    const raviSession = await login(app, 'ravi');
    const lndSession = await login(app, 'lnd');
    await db.updateTable('users').set({ tracker_inactive_since: new Date() }).where('id', 'in', [users.ravi!, users.lnd!]).execute();
    await db.updateTable('users').set({ local_sign_in: 1 }).where('id', '=', users.lnd!).execute();
    try {
      expect((await http().post('/api/v1/auth/refresh').set('cookie', raviSession.cookie).expect(401)).body.error.code).toBe('SESSION_ENDED');
      await http().post('/api/v1/auth/refresh').set('cookie', lndSession.cookie).expect(200);
    } finally {
      await db.updateTable('users').set({ tracker_inactive_since: null, local_sign_in: 0 }).where('id', 'in', [users.ravi!, users.lnd!]).execute();
    }
  });

  it('refuses a right tracker password for a different tracker person until a Super Admin confirms (review M2)', async () => {
    await db.updateTable('users').set({ tracker_person_id: 41, tracker_match_by: 'EMAIL' }).where('id', '=', users.sofia!).execute();
    tracker.state.accounts.set(at('sofia'), { password: 'Tracker-Sofia-4', personId: 77 });
    const sofiaSession = await login(app, 'sofia');
    expect((await signIn(at('sofia'), 'Tracker-Sofia-4').expect(401)).body.error.code).toBe('TRACKER_PERSON_CHANGED');
    const held = await db.selectFrom('users').select(['tracker_person_id', 'tracker_person_pending_id']).where('id', '=', users.sofia!).executeTakeFirstOrThrow();
    expect(held).toEqual({ tracker_person_id: 41, tracker_person_pending_id: 77 });
    await http().post('/api/v1/auth/refresh').set('cookie', sofiaSession.cookie).expect(401);
    const overview = (await http().get('/api/v1/tracker-sync').set(as('admin')).expect(200)).body as TrackerSyncOverview;
    expect(overview.linkChanges).toEqual([{ userId: users.sofia, fullName: expect.any(String), email: at('sofia'), trackerPersonId: 41, pendingTrackerPersonId: 77 }]);
    await http().post('/api/v1/tracker-sync/confirm-link').set(as('admin')).send({ userId: users.sofia, trackerPersonId: 77 }).expect(204);
    await signIn(at('sofia'), 'Tracker-Sofia-4').expect(200);
    expect(await audits('tracker_sign_in.link_confirmed')).toHaveLength(1);
  });

  it('local accounts: a Super Admin marks them, they use the SkillForge password, and the tracker is never asked', async () => {
    const lndSession = await login(app, 'lnd');
    const res = await http().put('/api/v1/tracker-sync/local-accounts').set(as('admin')).send({ email: at('lnd'), local: true }).expect(200);
    expect(res.body).toEqual({ local: true, temporaryPassword: null, expiresAt: null });
    // The way they sign in changed, so their sessions ended.
    await http().post('/api/v1/auth/refresh').set('cookie', lndSession.cookie).expect(401);
    const before = tracker.passwordCalls().length;
    await signIn(at('lnd'), LND_LOCAL).expect(200);
    expect(tracker.passwordCalls().length).toBe(before);
    expect(await audits('tracker_sign_in.local_account_set')).toHaveLength(1);
  });

  it('never leaves a person without a way to sign in', async () => {
    const put = (email: string, local: boolean) => http().put('/api/v1/tracker-sync/local-accounts').set(as('admin')).send({ email, local });
    // No SkillForge password yet: give a temporary one first.
    expect((await put(at('kiran'), true).expect(422)).body.error.code).toBe('NO_LOCAL_PASSWORD');
    // Not seen in the tracker by the last sync: they could not sign in with a tracker password.
    expect((await put(at('lnd'), false).expect(422)).body.error.code).toBe('NOT_IN_TRACKER');
    // The only local Super Admin stays local.
    await put(at('admin'), true).expect(200);
    // Matched only by employee ID: the tracker does not know this email, so they could not sign in (review M7).
    await db.updateTable('users').set({ tracker_person_id: 1, tracker_match_by: 'EMPLOYEE_ID' }).where('id', '=', users.admin!).execute();
    expect((await put(at('admin'), false).expect(422)).body.error.code).toBe('NOT_IN_TRACKER');
    await db.updateTable('users').set({ tracker_match_by: 'EMAIL' }).where('id', '=', users.admin!).execute();
    expect((await put(at('admin'), false).expect(422)).body.error.code).toBe('LAST_LOCAL_SUPER_ADMIN');
    // Nor by removing their Super Admin role or deactivating them (review I4), even by another Super Admin.
    const sa = await db.selectFrom('roles').select('id').where('code', '=', 'SUPER_ADMIN').where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
    await db.insertInto('user_roles').values({ id: newId(), user_id: users.lnd!, role_id: sa.id, scope_type: 'TENANT', assigned_by: users.admin! }).execute();
    await db.updateTable('users').set({ local_sign_in: 0 }).where('id', '=', users.lnd!).execute();
    try {
      const lndAsSuperAdmin = (await login(app, 'lnd')).token;
      const demote = await http().put(`/api/v1/people/${users.admin}/roles`).set({ authorization: `Bearer ${lndAsSuperAdmin}` }).send({ roles: [] }).expect(422);
      expect(demote.body.error.code).toBe('LAST_LOCAL_SUPER_ADMIN');
      const offboard = await http().post(`/api/v1/people/${users.admin}/offboard`).set({ authorization: `Bearer ${lndAsSuperAdmin}` }).expect(422);
      expect(offboard.body.error.code).toBe('LAST_LOCAL_SUPER_ADMIN');
    } finally {
      await db.deleteFrom('user_roles').where('user_id', '=', users.lnd!).where('role_id', '=', sa.id).execute();
    }
    // Only Super Admins may change local accounts (L&D Admin signs in again: marking ended their sessions).
    tokens.lnd = (await login(app, 'lnd')).token;
    await http().put('/api/v1/tracker-sync/local-accounts').set(as('lnd')).send({ email: at('kiran'), local: true }).expect(403);
  });

  it('sends tracker people to the tracker to change or reset their password', async () => {
    tokens.ravi = (await login(app, 'ravi')).token;
    const change = await http().post('/api/v1/auth/password').set(as('ravi')).send({ currentPassword: RAVI, newPassword: 'A brand new password 42' }).expect(422);
    expect(change.body.error.code).toBe('TRACKER_PASSWORD');
    await db.updateTable('users').set({ tracker_person_id: 2 }).where('id', '=', users.ravi!).execute();
    const reset = await http().post(`/api/v1/users/${users.ravi}/temporary-password`).set(as('admin')).expect(422);
    expect(reset.body.error.code).toBe('TRACKER_PASSWORD');
    // Nor can someone else: while tracker sign-in is on, only local accounts use a SkillForge password.
    expect((await http().post(`/api/v1/users/${users.kiran}/temporary-password`).set(as('admin')).expect(422)).body.error.code).toBe('TRACKER_PASSWORD');
  });

  it('makes an account local and gives a temporary password in one step (review M7)', async () => {
    const res = await http().put('/api/v1/tracker-sync/local-accounts').set(as('admin')).send({ email: at('kiran'), local: true, issueTemporaryPassword: true }).expect(200);
    expect(res.body).toMatchObject({ local: true, temporaryPassword: expect.any(String), expiresAt: expect.any(String) });
    const before = tracker.passwordCalls().length;
    const first = await signIn(at('kiran'), res.body.temporaryPassword).expect(200);
    expect(first.body.changeToken).toBeTruthy();
    expect(tracker.passwordCalls().length).toBe(before);
    expect((await audits('user.password.temporary_set')).some((a) => (a.details as { reason?: string }).reason === 'local_account')).toBe(true);
  });

  it('makes no SkillForge password for a new person who signs in with the tracker (review L12)', async () => {
    const res = await http().post('/api/v1/people').set(as('admin')).send({ email: at('new.joiner'), fullName: 'NEW JOINER', roles: [] }).expect(201);
    expect(res.body).toMatchObject({ temporaryPassword: null, expiresAt: null });
    const row = await db.selectFrom('users').select('password_hash').where('email', '=', at('new.joiner')).executeTakeFirstOrThrow();
    expect(row.password_hash).toBeNull();
  });

  it('refuses Google sign-in for someone marked inactive in the tracker (review L8)', async () => {
    await db.updateTable('users').set({ tracker_inactive_since: new Date() }).where('id', '=', users.ravi!).execute();
    try {
      const identity = { sub: 'google-ravi', email: at('ravi'), emailVerified: true, hostedDomain: DEMO_DOMAIN, name: 'Ravi' };
      await expect(app.get(AuthService).googleLogin(identity, { ip: '127.0.0.1', userAgent: 'test' })).rejects.toMatchObject({ code: 'ACCOUNT_INACTIVE' });
    } finally {
      await db.updateTable('users').set({ tracker_inactive_since: null }).where('id', '=', users.ravi!).execute();
    }
  });

  it('never writes a password to the logs or the audit trail', async () => {
    expect(logs.length).toBeGreaterThan(10);
    const allLogs = logs.join('\n');
    const audit = JSON.stringify(await db.selectFrom('audit_logs').select(['details', 'actor_email']).execute());
    for (const secret of SECRETS) {
      expect(allLogs).not.toContain(secret);
      expect(audit).not.toContain(secret);
    }
  });
});

describe('tracker sign-in with incomplete settings (review M1)', () => {
  it('fails closed: old SkillForge passwords stay unusable; only break-glass and local accounts work', async () => {
    const { db, users } = await resetDatabase();
    const logs: string[] = [];
    // The key line was lost in an edit: TRACKER_SIGN_IN is on but cannot be used.
    const app = await bootApp(testConfig({ TRACKER_SIGN_IN: 'on', TRACKER_EMAIL_DOMAIN: DEMO_DOMAIN }), { logSink: (l) => logs.push(l) });
    try {
      const http = () => request(app.getHttpServer());
      await db.updateTable('users').set({ password_hash: await hashPassword('Old-Ravi-Password-6') }).where('id', '=', users.ravi!).execute();
      await db.updateTable('users').set({ password_hash: await hashPassword(ADMIN_LOCAL) }).where('id', '=', users.admin!).execute();
      await db.updateTable('users').set({ password_hash: await hashPassword(LND_LOCAL), local_sign_in: 1 }).where('id', '=', users.lnd!).execute();
      const signIn = (email: string, password: string) => http().post('/api/v1/auth/password-login').send({ email, password });
      expect((await signIn(at('ravi'), 'Old-Ravi-Password-6').expect(503)).body.error.code).toBe('TRACKER_UNAVAILABLE');
      await signIn(at('admin'), ADMIN_LOCAL).expect(200);
      await signIn(at('lnd'), LND_LOCAL).expect(200);
      expect(logs.some((l) => l.includes('TRACKER_SIGN_IN is on but cannot be used'))).toBe(true);
      const admin = (await login(app, 'admin')).token;
      const overview = (await http().get('/api/v1/tracker-sync').set('authorization', `Bearer ${admin}`).expect(200)).body as TrackerSyncOverview;
      expect(overview.settings.signIn).toBe('incomplete');
      expect(overview.settings.problems[0]).toContain('fails closed');
    } finally {
      await app.close();
      await db.destroy();
    }
  });
});
