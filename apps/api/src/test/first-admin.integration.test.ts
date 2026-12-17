import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { SetupError, setUpFirstAdmin } from '../setup/first-admin';
import { bootApp, resetDatabase } from './helpers';

const DOMAIN = 'newco.test';

describe('first-admin setup command', () => {
  let app: NestExpressApplication;
  let db: DB;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    ({ db } = await resetDatabase());
    app = await bootApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it('creates the company and a Super Admin who signs in with the temporary password', async () => {
    const result = await setUpFirstAdmin(db, { domain: DOMAIN, email: 'Owner@NewCo.test', fullName: 'Ada Example', company: 'NewCo' });
    expect(result.action).toBe('created_company_and_admin');
    expect(result.email).toBe('owner@newco.test');

    const roles = await db.selectFrom('roles').select('code').where('tenant_id', '=', result.tenantId).execute();
    expect(roles.map((r) => r.code).sort()).toEqual(['AUDITOR', 'EMPLOYEE', 'LND_ADMIN', 'MANAGER', 'SUPER_ADMIN']);

    const step = await http().post('/api/v1/auth/password-login').send({ email: 'owner@newco.test', password: result.temporaryPassword }).expect(200);
    expect(step.body.passwordChangeRequired).toBe(true);
    const done = await http()
      .post('/api/v1/auth/password/first')
      .send({ changeToken: step.body.changeToken, newPassword: 'granite meadow pocket violin' })
      .expect(200);
    expect(done.body.user.roles).toEqual(['SUPER_ADMIN']);

    const audit = await db.selectFrom('audit_logs').select(['action', 'actor_email', 'details']).where('resource_id', '=', result.userId).execute();
    expect(audit[0]).toMatchObject({ action: 'setup.super_admin_created', actor_email: 'server-console' });
    expect(JSON.stringify(audit)).not.toContain(result.temporaryPassword);
  });

  it('adds a second Super Admin to the existing company without a company name', async () => {
    const result = await setUpFirstAdmin(db, { domain: DOMAIN, email: 'deputy@newco.test', fullName: 'Ben Example' });
    expect(result.action).toBe('created_admin');
  });

  it('gives an existing admin a new temporary password and unlocks them', async () => {
    for (let i = 0; i < 5; i++) await http().post('/api/v1/auth/password-login').send({ email: 'owner@newco.test', password: `wrong guess ${i}` });
    await http().post('/api/v1/auth/password-login').send({ email: 'owner@newco.test', password: 'granite meadow pocket violin' }).expect(423);

    const result = await setUpFirstAdmin(db, { domain: DOMAIN, email: 'owner@newco.test', newPassword: true });
    expect(result.action).toBe('new_temporary_password');
    const step = await http().post('/api/v1/auth/password-login').send({ email: 'owner@newco.test', password: result.temporaryPassword }).expect(200);
    expect(step.body.passwordChangeRequired).toBe(true);
  });

  it('explains what is wrong instead of guessing', async () => {
    const attempt = (input: Parameters<typeof setUpFirstAdmin>[1]) => setUpFirstAdmin(db, input).catch((e: unknown) => e);
    const cases: [Parameters<typeof setUpFirstAdmin>[1], string][] = [
      [{ domain: 'https://newco.test', email: 'a@newco.test' }, 'is not a domain name'],
      [{ domain: DOMAIN, email: 'someone@other.test', fullName: 'X' }, 'must be an address at newco.test'],
      [{ domain: 'fresh.test', email: 'a@fresh.test', fullName: 'X' }, 'Give the company name'],
      [{ domain: DOMAIN, email: 'owner@newco.test', fullName: 'X' }, 'already exists'],
      [{ domain: DOMAIN, email: 'nobody@newco.test', newPassword: true }, 'does not exist'],
      [{ domain: DOMAIN, email: 'new@newco.test' }, 'full name'],
    ];
    for (const [input, message] of cases) {
      const error = await attempt(input);
      expect(error).toBeInstanceOf(SetupError);
      expect((error as Error).message).toContain(message);
    }
    expect(await db.selectFrom('tenants').select('id').where('primary_domain', '=', 'fresh.test').executeTakeFirst()).toBeUndefined();
  });
});
