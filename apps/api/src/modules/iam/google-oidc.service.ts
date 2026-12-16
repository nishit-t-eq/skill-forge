import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { AppError } from '../../common/errors';
import { REDIS } from '../../common/redis';
import { CONFIG, type AppConfig } from '../../config/config';
import type { GoogleIdentity } from './auth.service';

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const STATE_TTL_SECONDS = 600;

export const GOOGLE_JWKS = Symbol('GOOGLE_JWKS');
export const GOOGLE_TOKEN_EXCHANGE = Symbol('GOOGLE_TOKEN_EXCHANGE');
export type TokenExchange = (code: string, codeVerifier: string) => Promise<{ id_token: string }>;

const b64url = (buf: Buffer) => buf.toString('base64url');

/** Google Authorization Code + PKCE flow (spec 9.1, ADR-003). */
@Injectable()
export class GoogleOidcService {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(GOOGLE_JWKS) private readonly jwks: JWTVerifyGetKey,
    @Inject(GOOGLE_TOKEN_EXCHANGE) private readonly exchange: TokenExchange,
  ) {}

  /** Value stored in the browser cookie that ties a `state` to the browser that started sign-in. */
  static stateBinding(state: string): string {
    return createHash('sha256').update(`sf-oidc:${state}`).digest('base64url');
  }

  get enabled(): boolean {
    return this.config.googleEnabled;
  }

  async authorizationUrl(): Promise<string> {
    this.assertEnabled();
    const state = b64url(randomBytes(24));
    const nonce = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    await this.redis.set(`oidc:${state}`, JSON.stringify({ verifier, nonce }), 'EX', STATE_TTL_SECONDS);
    const params = new URLSearchParams({
      client_id: this.config.GOOGLE_CLIENT_ID!,
      redirect_uri: this.config.GOOGLE_REDIRECT_URI!,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    if (this.config.GOOGLE_HOSTED_DOMAIN) params.set('hd', this.config.GOOGLE_HOSTED_DOMAIN);
    return `${AUTH_ENDPOINT}?${params.toString()}`;
  }

  /** Exchanges the code and verifies the ID token. State is single use. */
  async handleCallback(code: string, state: string): Promise<GoogleIdentity> {
    this.assertEnabled();
    const raw = await this.redis.getdel(`oidc:${state}`);
    if (!raw) throw AppError.badRequest('OIDC_STATE_INVALID', 'Sign-in session expired. Please try again.');
    const { verifier, nonce } = JSON.parse(raw) as { verifier: string; nonce: string };
    const { id_token } = await this.exchange(code, verifier);
    return this.verifyIdToken(id_token, nonce);
  }

  async verifyIdToken(idToken: string, expectedNonce: string): Promise<GoogleIdentity> {
    const { payload } = await jwtVerify(idToken, this.jwks, {
      issuer: ISSUERS,
      audience: this.config.GOOGLE_CLIENT_ID,
      algorithms: ['RS256'],
    }).catch(() => {
      throw AppError.unauthorized('Google sign-in could not be verified.', 'GOOGLE_TOKEN_INVALID');
    });
    if (payload.nonce !== expectedNonce || typeof payload.sub !== 'string' || typeof payload.email !== 'string') {
      throw AppError.unauthorized('Google sign-in could not be verified.', 'GOOGLE_TOKEN_INVALID');
    }
    return {
      sub: payload.sub,
      email: payload.email,
      emailVerified: payload.email_verified === true,
      hostedDomain: typeof payload.hd === 'string' ? payload.hd : undefined,
      name: typeof payload.name === 'string' ? payload.name : undefined,
    };
  }

  private assertEnabled() {
    if (!this.enabled) throw AppError.notFound('Google sign-in');
  }
}

export const googleProviders = [
  { provide: GOOGLE_JWKS, useFactory: () => createRemoteJWKSet(new URL(JWKS_URL)) },
  {
    provide: GOOGLE_TOKEN_EXCHANGE,
    inject: [CONFIG],
    useFactory:
      (config: AppConfig): TokenExchange =>
      async (code, codeVerifier) => {
        const res = await fetch(TOKEN_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            code_verifier: codeVerifier,
            client_id: config.GOOGLE_CLIENT_ID ?? '',
            client_secret: config.GOOGLE_CLIENT_SECRET ?? '',
            redirect_uri: config.GOOGLE_REDIRECT_URI ?? '',
            grant_type: 'authorization_code',
          }),
        });
        if (!res.ok) throw AppError.unauthorized('Google sign-in failed.', 'GOOGLE_EXCHANGE_FAILED');
        return (await res.json()) as { id_token: string };
      },
  },
];
