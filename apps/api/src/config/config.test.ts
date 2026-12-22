import { describe, expect, it } from 'vitest';
import { clock } from '../common/clock';
import { TEST_NOW } from '../test/setup-clock';
import { applyClockSetting, DEV_CERT_SIGNING_SECRET, loadConfig } from './config';

const base = { JWT_SECRET: 'x'.repeat(40), CERT_SIGNING_SECRET: 'c'.repeat(40) };

describe('loadConfig', () => {
  it('refuses development login in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', AUTH_DEV_LOGIN: 'true' })).toThrow(/AUTH_DEV_LOGIN/);
  });

  it('refuses to start in production without a certificate signing secret', () => {
    expect(() => loadConfig({ JWT_SECRET: 'x'.repeat(40) })).toThrow(/CERT_SIGNING_SECRET is required/);
    expect(() => loadConfig({ ...base, CERT_SIGNING_SECRET: 'short' })).toThrow(/CERT_SIGNING_SECRET must be at least 32/);
    expect(loadConfig(base).CERT_SIGNING_SECRET).toBe('c'.repeat(40));
  });

  it('uses a fixed development signing secret outside production', () => {
    expect(loadConfig({ JWT_SECRET: 'x'.repeat(40), NODE_ENV: 'development' }).CERT_SIGNING_SECRET).toBe(DEV_CERT_SIGNING_SECRET);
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

  it('pins the clock with SKILLFORGE_FIXED_NOW only in development and tests, and refuses it in production', () => {
    expect(() => loadConfig({ ...base, SKILLFORGE_FIXED_NOW: '2026-12-16T10:00:00Z' })).toThrow(/SKILLFORGE_FIXED_NOW is only allowed/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', SKILLFORGE_FIXED_NOW: '2026-12-16T10:00:00Z' })).toThrow(/SKILLFORGE_FIXED_NOW/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'test', SKILLFORGE_FIXED_NOW: 'next tuesday' })).toThrow(/SKILLFORGE_FIXED_NOW must be a date and time/);
    // Even a hand-built production config is refused when applied.
    expect(() => applyClockSetting({ NODE_ENV: 'production', SKILLFORGE_FIXED_NOW: '2026-12-16T10:00:00Z' })).toThrow(/SKILLFORGE_FIXED_NOW/);
    try {
      applyClockSetting(loadConfig({ ...base, NODE_ENV: 'development', SKILLFORGE_FIXED_NOW: '2030-02-03T04:05:06Z' }));
      expect(clock.todayUtc()).toBe('2030-02-03');
      expect(Math.abs(clock.ms() - Date.parse('2030-02-03T04:05:06Z'))).toBeLessThan(5_000);
      // Unset: a pinned clock is left alone, and production never pins.
      applyClockSetting(loadConfig(base));
      expect(clock.todayUtc()).toBe('2030-02-03');
    } finally {
      clock.pin(TEST_NOW);
    }
  });

  it('uses secure cookies unless the app is served over plain http', () => {
    expect(loadConfig({ ...base, APP_BASE_URL: 'https://skillforge.example' }).cookieSecure).toBe(true);
    expect(loadConfig({ ...base, APP_BASE_URL: 'http://localhost:5173' }).cookieSecure).toBe(false);
  });
  it('keeps email off while SMTP_HOST is empty, and needs a sender when it is set', () => {
    const off = loadConfig({ ...base, SMTP_HOST: '' });
    expect(off.emailEnabled).toBe(false);
    expect(off).toMatchObject({ SMTP_PORT: 587, SMTP_SECURE: false, MAIL_MAX_PER_MINUTE: 20 });
    expect(() => loadConfig({ ...base, SMTP_HOST: 'smtp-relay.example' })).toThrow(/MAIL_FROM is required/);
    const on = loadConfig({ ...base, SMTP_HOST: 'smtp-relay.example', MAIL_FROM: 'SkillForge <skillforge@your-company.example>', SMTP_PORT: '465', SMTP_SECURE: 'true' });
    expect(on).toMatchObject({ emailEnabled: true, SMTP_PORT: 465, SMTP_SECURE: true });
    expect(() => loadConfig({ ...base, SMTP_HOST: 'smtp-relay.example', MAIL_FROM: 'a@b.example', SMTP_PASSWORD: 'p' })).toThrow(/SMTP_USER is empty/);
  });
  it('keeps the virus scan off while CLAMAV_HOST is empty, and checks its settings', () => {
    const off = loadConfig({ ...base, CLAMAV_HOST: '' });
    expect(off).toMatchObject({ virusScanEnabled: false, CLAMAV_PORT: 3310, CLAMAV_TIMEOUT_MS: 15000 });
    expect(loadConfig({ ...base, CLAMAV_HOST: 'clamav', CLAMAV_PORT: '3311', CLAMAV_TIMEOUT_MS: '5000' })).toMatchObject({ virusScanEnabled: true, CLAMAV_HOST: 'clamav', CLAMAV_PORT: 3311, CLAMAV_TIMEOUT_MS: 5000 });
    expect(loadConfig({ ...base, CLAMAV_HOST: '127.0.0.1' }).virusScanEnabled).toBe(true);
    expect(() => loadConfig({ ...base, CLAMAV_HOST: 'tcp://clamav:3310' })).toThrow(/CLAMAV_HOST/);
    expect(() => loadConfig({ ...base, CLAMAV_HOST: 'clamav', CLAMAV_PORT: '70000' })).toThrow(/CLAMAV_PORT/);
    expect(() => loadConfig({ ...base, CLAMAV_HOST: 'clamav', CLAMAV_TIMEOUT_MS: '10' })).toThrow(/CLAMAV_TIMEOUT_MS/);
  });
  it('accepts host names, addresses and ranges in WEBHOOK_ALLOW_PRIVATE_HOSTS', () => {
    expect(loadConfig(base).WEBHOOK_ALLOW_PRIVATE_HOSTS).toBeUndefined();
    expect(loadConfig({ ...base, WEBHOOK_ALLOW_PRIVATE_HOSTS: 'hr.internal.example, 10.20.0.0/16,192.168.5.9,fd12::/64' }).WEBHOOK_ALLOW_PRIVATE_HOSTS).toContain('10.20.0.0/16');
    const pairs = 'hr.internal.example=10.20.0.0/16, hr.internal.example=10.30.0.7, wiki.internal.example = fd12::/64';
    expect(loadConfig({ ...base, WEBHOOK_ALLOW_PRIVATE_HOSTS: pairs }).WEBHOOK_ALLOW_PRIVATE_HOSTS).toBe(pairs);
    for (const bad of ['10.0.0.0/33', 'https://hr.internal.example', 'hr internal', '10.0.0.0/8/1', 'hr.internal.example=', 'hr.internal.example=intranet', '10.0.0.1=10.0.0.0/8', 'a=10.0.0.1=10.0.0.2', 'hr.internal.example/24']) {
      expect(() => loadConfig({ ...base, WEBHOOK_ALLOW_PRIVATE_HOSTS: bad }), bad).toThrow(/WEBHOOK_ALLOW_PRIVATE_HOSTS/);
    }
  });
});
