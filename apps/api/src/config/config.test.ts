import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';

const base = { JWT_SECRET: 'x'.repeat(40) };

describe('loadConfig', () => {
  it('refuses development login in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', AUTH_DEV_LOGIN: 'true' })).toThrow(/AUTH_DEV_LOGIN/);
  });

  it('requires a long JWT secret', () => {
    expect(() => loadConfig({ JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
  });

  it('treats empty values as unset and keeps Google off without a full client', () => {
    const c = loadConfig({ ...base, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: '', GOOGLE_REDIRECT_URI: '' });
    expect(c.googleEnabled).toBe(false);
  });

  it('works out the app and Google redirect addresses from SERVER_NAME', () => {
    const c = loadConfig({ ...base, SERVER_NAME: 'learn.example.com', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' });
    expect(c.APP_BASE_URL).toBe('https://learn.example.com');
    expect(c.GOOGLE_REDIRECT_URI).toBe('https://learn.example.com/api/v1/auth/google/callback');
    expect(c.googleEnabled).toBe(true);
    expect(c.cookieSecure).toBe(true);
  });

  it('lets explicit addresses override SERVER_NAME', () => {
    const c = loadConfig({ ...base, SERVER_NAME: 'learn.example.com', APP_BASE_URL: 'https://other.example.com/', GOOGLE_REDIRECT_URI: 'https://sso.example.com/cb' });
    expect(c.APP_BASE_URL).toBe('https://other.example.com');
    expect(c.GOOGLE_REDIRECT_URI).toBe('https://sso.example.com/cb');
  });

  it('refuses a SERVER_NAME that is not a host name', () => {
    expect(() => loadConfig({ ...base, SERVER_NAME: 'https://learn.example.com' })).toThrow(/SERVER_NAME/);
    expect(() => loadConfig({ ...base, SERVER_NAME: 'learn example.com' })).toThrow(/SERVER_NAME/);
  });

  it('fails closed: production by default, so dev login without NODE_ENV is refused', () => {
    expect(loadConfig(base).NODE_ENV).toBe('production');
    expect(() => loadConfig({ ...base, AUTH_DEV_LOGIN: 'true' })).toThrow(/AUTH_DEV_LOGIN/);
    expect(loadConfig({ ...base, NODE_ENV: 'development', AUTH_DEV_LOGIN: 'true' }).AUTH_DEV_LOGIN).toBe(true);
  });

  it('uses secure cookies unless the app is served over plain http', () => {
    expect(loadConfig({ ...base, APP_BASE_URL: 'https://skillforge.example' }).cookieSecure).toBe(true);
    expect(loadConfig({ ...base, APP_BASE_URL: 'http://localhost:5173' }).cookieSecure).toBe(false);
  });
});
