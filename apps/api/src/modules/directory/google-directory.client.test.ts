import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeJwt, exportPKCS8, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GoogleDirectoryClient } from './google-directory.client';

/** The Google client against a fake `fetch`: no network. */
describe('Google directory client', () => {
  let dir: string;
  let keyFile: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sf-gdir-'));
    keyFile = join(dir, 'key.json');
    const { privateKey } = await generateKeyPair('RS256', { extractable: true });
    writeFileSync(keyFile, JSON.stringify({ type: 'service_account', client_email: 'sync@project.iam.example', private_key: await exportPKCS8(privateKey) }), { mode: 0o600 });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('signs in as the admin with the read-only scope and reads every page', async () => {
    const calls: string[] = [];
    let assertion = '';
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url.startsWith('https://oauth2.googleapis.com/token')) {
        assertion = new URLSearchParams(String(init!.body)).get('assertion')!;
        return json(200, { access_token: 'at' });
      }
      expect((init!.headers as Record<string, string>).authorization).toBe('Bearer at');
      const page = new URL(url).searchParams.get('pageToken');
      return page
        ? json(200, { users: [{ id: '2', primaryEmail: 'b@skillforge.test', name: { fullName: 'B' } }] })
        : json(200, { users: [{ id: '1', primaryEmail: 'a@skillforge.test', name: { fullName: 'A' } }, { nonsense: true }], nextPageToken: 'p2' });
    }) as typeof fetch;
    const people = await new GoogleDirectoryClient(keyFile, 'it.admin@skillforge.test', fetchFn).listPeople('skillforge.test');
    expect(people.map((p) => p.email)).toEqual(['a@skillforge.test', 'b@skillforge.test']);
    expect(calls).toHaveLength(3);
    expect(new URL(calls[1]!).searchParams.get('domain')).toBe('skillforge.test');
    expect(decodeJwt(assertion)).toMatchObject({
      iss: 'sync@project.iam.example',
      sub: 'it.admin@skillforge.test',
      scope: 'https://www.googleapis.com/auth/admin.directory.user.readonly',
    });
  });

  it('explains missing delegation and denied access in plain words', async () => {
    const noDelegation = (async () => json(401, { error: 'unauthorized_client' })) as unknown as typeof fetch;
    await expect(new GoogleDirectoryClient(keyFile, 'x@skillforge.test', noDelegation).listPeople('skillforge.test')).rejects.toThrow(/Domain-wide delegation is not granted/);
    const denied = (async (url: string) => (url.includes('token') ? json(200, { access_token: 'at' }) : json(403, { error: { status: 'PERMISSION_DENIED' } }))) as unknown as typeof fetch;
    await expect(new GoogleDirectoryClient(keyFile, 'x@skillforge.test', denied).listPeople('skillforge.test')).rejects.toThrow(/Admin SDK API/);
  });

  it('refuses a key file that is not a service account key', async () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"type":"authorized_user"}');
    await expect(new GoogleDirectoryClient(bad, 'x@skillforge.test', fetch).listPeople('skillforge.test')).rejects.toThrow(/not a service account key/);
  });
});
