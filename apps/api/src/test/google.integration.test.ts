import type { NestExpressApplication } from '@nestjs/platform-express';
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REDIS } from '../common/redis';
import type { DB } from '../db/database';
import { AuthService, LoginError } from '../modules/iam/auth.service';
import { GoogleOidcService } from '../modules/iam/google-oidc.service';
import { bootApp, fakeGoogleKeys, resetDatabase, testConfig } from './helpers';

const meta = { ip: '127.0.0.1', userAgent: 'vitest' };

describe('Google sign-in', () => {
  let app: NestExpressApplication;
  let db: DB;
  let auth: AuthService;
  let google: GoogleOidcService;
  let sign: (claims: Record<string, unknown>) => Promise<string>;
  let lastIdToken = '';

  beforeAll(async () => {
    ({ db } = await resetDatabase());
    app = await bootApp();
    auth = app.get(AuthService);
    const keys = await fakeGoogleKeys();
    sign = keys.sign;
    google = new GoogleOidcService(testConfig(), app.get<Redis>(REDIS), keys.jwks, async () => ({ id_token: lastIdToken }));
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  async function flow(claims: Record<string, unknown>) {
    const url = new URL(await google.authorizationUrl());
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const state = url.searchParams.get('state')!;
    lastIdToken = await sign({ nonce: url.searchParams.get('nonce'), ...claims });
    return { state, identity: () => google.handleCallback('code', state) };
  }

  it('signs in an existing user from the company domain and links the Google subject', async () => {
    const { identity } = await flow({ sub: 'g-123', email: 'priya@skillforge.test', email_verified: true, hd: 'skillforge.test' });
    const user = await auth.googleLogin(await identity(), meta);
    expect(user.full_name).toBe('PRIYA MEHRA DESAI');
    const row = await db.selectFrom('users').select('google_sub').where('id', '=', user.id).executeTakeFirstOrThrow();
    expect(row.google_sub).toBe('g-123');
  });

  it('rejects accounts from another hosted domain', async () => {
    const { identity } = await flow({ sub: 'g-9', email: 'priya@other.example', email_verified: true, hd: 'other.example' });
    await expect(auth.googleLogin(await identity(), meta)).rejects.toMatchObject({ reason: 'domain_not_allowed' });
  });

  it('rejects personal Google accounts that have no hosted domain', async () => {
    const { identity } = await flow({ sub: 'g-10', email: 'someone@gmail.com', email_verified: true });
    await expect(auth.googleLogin(await identity(), meta)).rejects.toBeInstanceOf(LoginError);
  });

  it('does not create accounts when auto-provisioning is off', async () => {
    const { identity } = await flow({ sub: 'g-11', email: 'newhire@skillforge.test', email_verified: true, hd: 'skillforge.test' });
    await expect(auth.googleLogin(await identity(), meta)).rejects.toMatchObject({ reason: 'no_account' });
  });

  it('rejects a token issued with a different nonce', async () => {
    const url = new URL(await google.authorizationUrl());
    lastIdToken = await sign({ nonce: 'other', sub: 'g-1', email: 'priya@skillforge.test', email_verified: true, hd: 'skillforge.test' });
    await expect(google.handleCallback('code', url.searchParams.get('state')!)).rejects.toMatchObject({ code: 'GOOGLE_TOKEN_INVALID' });
  });

  it('accepts each state value only once', async () => {
    const { state, identity } = await flow({ sub: 'g-123', email: 'priya@skillforge.test', email_verified: true, hd: 'skillforge.test' });
    await identity();
    await expect(google.handleCallback('code', state)).rejects.toMatchObject({ code: 'OIDC_STATE_INVALID' });
  });
});
