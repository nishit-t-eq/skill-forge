import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { hashPassword } from '../modules/iam/password-hash';
import { TRACKER_UNAVAILABLE } from '../modules/iam/password.service';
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
  let tracker: Awaited<ReturnType<typeof startFakeTracker>>;
  const logs: string[] = [];
  const tokens: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const signIn = (email: string, password: string) => http().post('/api/v1/auth/password-login').send({ email, password });
  const audits = (action: string) => db.selectFrom('audit_logs').select(['action', 'details', 'resource_id']).where('action', '=', action).execute();

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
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

  it("passes on the tracker's own rate limit", async () => {
    tracker.state.passwordMode = 'rate-limited';
    expect((await signIn(at('ravi'), RAVI).expect(429)).body.error).toMatchObject({ code: 'TOO_MANY_ATTEMPTS', message: 'Too many sign-in attempts. Try again in 2 minutes.' });
  });

  it('lets a Super Admin in with the SkillForge password only while the tracker cannot be reached (break-glass)', async () => {
    // Tracker up: the tracker decides; the local password is not a way in.
    await signIn(at('admin'), ADMIN_LOCAL).expect(401);
    await db.updateTable('users').set({ failed_sign_ins: 0 }).where('id', '=', users.admin!).execute();
    tracker.state.passwordMode = 'down';
    await signIn(at('admin'), ADMIN_LOCAL).expect(200);
    expect(await audits('auth.login.break_glass')).toHaveLength(1);
    // A wrong local password still counts toward the lockout.
    await signIn(at('admin'), 'wrong-guess-local').expect(401);
    // Others get the clear message, not the local password check.
    expect((await signIn(at('lnd'), LND_LOCAL).expect(503)).body.error.code).toBe('TRACKER_UNAVAILABLE');
    await db.updateTable('users').set({ failed_sign_ins: 0 }).where('id', '=', users.admin!).execute();
  });

  it('local accounts: a Super Admin marks them, they use the SkillForge password, and the tracker is never asked', async () => {
    const lndSession = await login(app, 'lnd');
    const res = await http().put('/api/v1/tracker-sync/local-accounts').set(as('admin')).send({ email: at('lnd'), local: true }).expect(200);
    expect(res.body).toEqual([{ id: users.lnd, fullName: 'HELENA BROOKS', email: at('lnd') }]);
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
    await db.updateTable('users').set({ tracker_person_id: 1 }).where('id', '=', users.admin!).execute();
    expect((await put(at('admin'), false).expect(422)).body.error.code).toBe('LAST_LOCAL_SUPER_ADMIN');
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
    // Someone not in the tracker can still get a temporary password (to be marked local afterwards).
    await http().post(`/api/v1/users/${users.kiran}/temporary-password`).set(as('admin')).expect(200);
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
