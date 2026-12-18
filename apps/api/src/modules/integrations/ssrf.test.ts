import type { LookupAddress } from 'node:dns';
import { describe, expect, it } from 'vitest';
import { blockedAddressReason, checkTargetAddress, guardedLookup, parseAllowList } from './ssrf';

const prod = parseAllowList(undefined, false);
const fakeDns = (map: Record<string, string[]>) => (host: string, cb: (err: NodeJS.ErrnoException | null, a: LookupAddress[]) => void) => {
  const list = map[host];
  if (!list) return cb(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }), []);
  cb(null, list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
};

describe('webhook address checks (ADR-023)', () => {
  it('allows public addresses and refuses private, loopback, link-local and metadata ones', () => {
    for (const a of ['93.184.216.34', '2606:4700::1111', '8.8.8.8']) expect(blockedAddressReason('hooks.skillforge.test', a, prod), a).toBeNull();
    for (const a of ['10.1.2.3', '172.16.0.1', '192.168.1.1', '127.0.0.1', '100.64.0.1', '::1', 'fd12::1', '::ffff:10.0.0.1', '::ffff:c0a8:105', '64:ff9b::a00:1']) {
      expect(blockedAddressReason('hooks.skillforge.test', a, prod), a).toMatch(/private or internal/);
    }
    for (const a of ['169.254.169.254', '0.0.0.0', 'fe80::1', 'fd00:ec2::254', '224.0.0.1', '255.255.255.255', '::']) {
      expect(blockedAddressReason('hooks.skillforge.test', a, prod), a).toMatch(/link-local, metadata or reserved/);
    }
  });

  it('lets listed company hosts and ranges through, but never link-local or metadata addresses', () => {
    const policy = parseAllowList('hr.internal.example, 10.20.0.0/16, 192.168.5.9', false);
    expect(blockedAddressReason('hr.internal.example', '10.9.9.9', policy)).toBeNull();
    expect(blockedAddressReason('other.internal.example', '10.20.3.4', policy)).toBeNull();
    expect(blockedAddressReason('other.internal.example', '192.168.5.9', policy)).toBeNull();
    expect(blockedAddressReason('other.internal.example', '10.21.0.1', policy)).not.toBeNull();
    expect(blockedAddressReason('hr.internal.example', '169.254.169.254', policy)).not.toBeNull();
  });

  it('allows localhost only in development and tests', () => {
    expect(blockedAddressReason('localhost', '127.0.0.1', parseAllowList('', true))).toBeNull();
    expect(blockedAddressReason('localhost', '127.0.0.1', prod)).not.toBeNull();
    // Another name pointing at loopback is still refused.
    expect(blockedAddressReason('sneaky.skillforge.test', '127.0.0.1', parseAllowList('', true))).not.toBeNull();
  });

  it('checks every address a host name points to', async () => {
    const dns = fakeDns({ 'hooks.skillforge.test': ['93.184.216.34'], 'mixed.skillforge.test': ['93.184.216.34', '10.0.0.5'] });
    expect(await checkTargetAddress('https://hooks.skillforge.test/x', prod, dns)).toBeNull();
    expect(await checkTargetAddress('https://mixed.skillforge.test/x', prod, dns)).toMatch(/10\.0\.0\.5/);
    expect(await checkTargetAddress('https://missing.skillforge.test/x', prod, dns)).toMatch(/could not be found/);
    expect(await checkTargetAddress('https://[fd00:ec2::254]/x', prod, dns)).toMatch(/metadata/);
  });

  it('refuses the connection at send time when the name now points inside', async () => {
    const lookup = guardedLookup(prod, fakeDns({ 'rebind.skillforge.test': ['127.0.0.1'], 'ok.skillforge.test': ['93.184.216.34'] }));
    const run = (host: string) =>
      new Promise<{ err: NodeJS.ErrnoException | null; address: unknown }>((resolve) =>
        lookup(host, {}, (err, address) => resolve({ err, address })),
      );
    const blocked = await run('rebind.skillforge.test');
    expect(blocked.err?.code).toBe('EBLOCKEDADDRESS');
    const ok = await run('ok.skillforge.test');
    expect(ok).toEqual({ err: null, address: '93.184.216.34' });
  });
});
