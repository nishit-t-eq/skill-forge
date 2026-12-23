import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { DEMO_DOMAIN } from '../seed/demo-seed';
import { bootApp, login, resetDatabase, testConfig } from './helpers';
import { clock } from '../common/clock';

const GOOD = 'river lantern copper ninety';
const NEWER = 'maple orbit violet harbour';

describe('password sign-in (ADR-015)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  const tokens: Record<string, string> = {};
  const issued: string[] = [];
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const email = (key: string) => `${key}@${DEMO_DOMAIN}`;
  const signIn = (address: string, password: string) => http().post('/api/v1/auth/password-login').send({ email: address, password });
  const setTemporary = async (by: string, userId: string) => {
    const res = await http().post(`/api/v1/users/${userId}/temporary-password`).set(as(by)).expect(200);
    issued.push(res.body.temporaryPassword as string);
    return res.body as { temporaryPassword: string; expiresAt: string };
  };
  /** Temporary password, then choose GOOD: leaves `who` with a real password. */
  const givePassword = async (who: string, userId: string) => {
    const { temporaryPassword } = await setTemporary('lnd', userId);
    const step = (await signIn(email(who), temporaryPassword).expect(200)).body;
    await http().post('/api/v1/auth/password/first').send({ changeToken: step.changeToken, newPassword: GOOD }).expect(200);
  };

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'admin', 'manager.eng']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
  });

  it('shows password sign-in in the sign-in options', async () => {
    const res = await http().get('/api/v1/auth/config').expect(200);
    expect(res.body.passwordLoginEnabled).toBe(true);
  });

  it('goes from a temporary password to a chosen one, then signs in normally', async () => {
    const { temporaryPassword, expiresAt } = await setTemporary('lnd', users.ravi!);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(clock.ms() + 71 * 3600 * 1000);

    const step = await signIn(email('ravi'), temporaryPassword).expect(200);
    expect(step.body).toMatchObject({ passwordChangeRequired: true, email: email('ravi') });
    expect(step.body.accessToken).toBeUndefined();
    expect(step.headers['set-cookie']).toBeUndefined();

    const weak = await http().post('/api/v1/auth/password/first').send({ changeToken: step.body.changeToken, newPassword: 'short' }).expect(422);
    expect(weak.body.error.message).toContain('Use at least 12 characters.');
    const same = await http().post('/api/v1/auth/password/first').send({ changeToken: step.body.changeToken, newPassword: temporaryPassword }).expect(422);
    expect(same.body.error.message).toBe('Choose a password different from the temporary one.');

    const done = await http().post('/api/v1/auth/password/first').send({ changeToken: step.body.changeToken, newPassword: GOOD }).expect(200);
    expect(done.body.user.email).toBe(email('ravi'));
    await http().get('/api/v1/auth/me').set('authorization', `Bearer ${done.body.accessToken}`).expect(200);

    // The change step works once only, and the temporary password no longer signs in.
    await http().post('/api/v1/auth/password/first').send({ changeToken: step.body.changeToken, newPassword: NEWER }).expect(401);
    await signIn(email('ravi'), temporaryPassword).expect(401);
    const normal = await signIn(email('ravi'), GOOD).expect(200);
    expect(normal.body.accessToken).toBeTruthy();
    expect(String(normal.headers['set-cookie'])).toContain('sf_rt=');
  });

  it('gives the same answer for an unknown email, an unknown company and a wrong password', async () => {
    const a = await signIn(email('nobody'), GOOD).expect(401);
    const b = await signIn('someone@unknown-company.test', GOOD).expect(401);
    const c = await signIn(email('ravi'), 'wrong password here').expect(401);
    const d = await signIn(email('priya'), GOOD).expect(401); // has no password
    for (const r of [a, b, c, d]) expect(r.body.error).toMatchObject({ code: 'WRONG_CREDENTIALS', message: 'The email or password is wrong.' });
    await signIn(email('ravi'), GOOD).expect(200); // resets the count of wrong passwords
  });

  it('locks after five wrong passwords, even for the right one, until an admin unlocks', async () => {
    await givePassword('tomas', users.tomas!);
    for (let i = 0; i < 4; i++) await signIn(email('tomas'), `wrong password ${i}`).expect(401);
    const fifth = await signIn(email('tomas'), 'wrong password 5').expect(423);
    expect(fifth.body.error.message).toBe('Too many wrong passwords. Try again in 15 minutes, or ask an admin to unlock your account.');
    await signIn(email('tomas'), GOOD).expect(423);

    const list = (await http().get('/api/v1/users').set(as('lnd')).expect(200)).body as { id: string; passwordStatus?: string }[];
    expect(list.find((u) => u.id === users.tomas)?.passwordStatus).toBe('LOCKED');
    expect(list.find((u) => u.id === users.priya)?.passwordStatus).toBe('NONE');
    expect(list.find((u) => u.id === users.ravi)?.passwordStatus).toBe('SET');
    // Managers see the list without password details.
    const managerList = (await http().get('/api/v1/users').set(as('manager.eng')).expect(200)).body as Record<string, unknown>[];
    expect(managerList.every((u) => !('passwordStatus' in u) && !('password_hash' in u))).toBe(true);

    await http().post(`/api/v1/users/${users.tomas}/unlock`).set(as('lnd')).expect(200);
    await http().post(`/api/v1/users/${users.tomas}/unlock`).set(as('lnd')).expect(409);
    await signIn(email('tomas'), GOOD).expect(200);

    const audit = await db.selectFrom('audit_logs').select('action').where('resource_id', '=', users.tomas!).execute();
    const actions = audit.map((a) => a.action);
    expect(actions.filter((a) => a === 'auth.sign_in_failed').length).toBeGreaterThanOrEqual(6);
    expect(actions).toContain('auth.account_locked');
    expect(actions).toContain('user.password.unlocked');
  });

  it('refuses an expired temporary password', async () => {
    const { temporaryPassword } = await setTemporary('lnd', users.kiran!);
    await db.updateTable('users').set({ password_expires_at: new Date(clock.ms() - 1000) }).where('id', '=', users.kiran!).execute();
    const res = await signIn(email('kiran'), temporaryPassword).expect(401);
    expect(res.body.error.code).toBe('TEMPORARY_EXPIRED');
  });

  it('limits who may issue temporary passwords', async () => {
    await http().post(`/api/v1/users/${users.omar}/temporary-password`).set(as('manager.eng')).expect(403);
    const self = await http().post(`/api/v1/users/${users.lnd}/temporary-password`).set(as('lnd')).expect(403);
    expect(self.body.error.message).toBe('Use "Change password" for your own account.');
    const superTarget = await http().post(`/api/v1/users/${users.admin}/temporary-password`).set(as('lnd')).expect(403);
    expect(superTarget.body.error.message).toBe('Only a Super Admin can change a person who is Super Admin.');
    await setTemporary('admin', users.lnd!);
  });

  it('changes one’s own password and ends the other sessions', async () => {
    const first = await signIn(email('ravi'), GOOD).expect(200);
    const otherCookie = String((first.headers['set-cookie'] as unknown as string[])[0]).split(';')[0]!;
    const second = await signIn(email('ravi'), GOOD).expect(200);
    const bearer = { authorization: `Bearer ${second.body.accessToken}` };

    const wrong = await http().post('/api/v1/auth/password').set(bearer).send({ currentPassword: 'not it at all', newPassword: NEWER }).expect(422);
    expect(wrong.body.error.code).toBe('WRONG_PASSWORD');
    const changed = await http().post('/api/v1/auth/password').set(bearer).send({ currentPassword: GOOD, newPassword: NEWER }).expect(200);
    expect(changed.body.accessToken).toBeTruthy();

    await http().post('/api/v1/auth/refresh').set('cookie', otherCookie).expect(401);
    await signIn(email('ravi'), GOOD).expect(401);
    await signIn(email('ravi'), NEWER).expect(200);

    // Someone signed in with Google only has no password to change.
    const noPassword = await http().post('/api/v1/auth/password').set(as('manager.eng')).send({ currentPassword: 'x', newPassword: NEWER }).expect(422);
    expect(noPassword.body.error.code).toBe('NO_PASSWORD');
  });

  it('never writes a password or hash to the audit log', async () => {
    const rows = await db.selectFrom('audit_logs').select('details').execute();
    const text = JSON.stringify(rows);
    for (const p of [...issued, GOOD, NEWER]) expect(text).not.toContain(p);
    expect(text).not.toContain('scrypt$');
  });

  it('can be turned off', async () => {
    const off = await bootApp(testConfig({ AUTH_PASSWORD_LOGIN: 'false' }));
    try {
      const cfg = await request(off.getHttpServer()).get('/api/v1/auth/config').expect(200);
      expect(cfg.body.passwordLoginEnabled).toBe(false);
      await request(off.getHttpServer()).post('/api/v1/auth/password-login').send({ email: email('ravi'), password: NEWER }).expect(404);
    } finally {
      await off.close();
    }
  });
});
