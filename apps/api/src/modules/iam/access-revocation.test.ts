import type Redis from 'ioredis';
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../../config/config';
import { AccessRevocation, accessRevocationTtlSeconds } from './access-revocation';

const config = { ACCESS_TOKEN_TTL_SECONDS: 900 } as AppConfig;

function fakeRedis(store = new Map<string, string>(), down = false) {
  return {
    store,
    async get(key: string) {
      if (down) throw new Error('connect ECONNREFUSED');
      return store.get(key) ?? null;
    },
    async set(key: string, value: string) {
      if (down) throw new Error('connect ECONNREFUSED');
      store.set(key, value);
      return 'OK';
    },
  };
}

describe('AccessRevocation', () => {
  it('outlives the longest token (the 1-hour file viewing cookie)', () => {
    expect(accessRevocationTtlSeconds(config)).toBe(3660);
    expect(accessRevocationTtlSeconds({ ACCESS_TOKEN_TTL_SECONDS: 3600 })).toBe(3660);
  });

  it('refuses tokens issued before the marker and accepts later ones', async () => {
    const redis = fakeRedis();
    const r = new AccessRevocation(redis as unknown as Redis, config);
    await r.assertNotRevoked('u1', 1000);
    await r.revoke('u1');
    const at = Number(redis.store.get('authrev:u1'));
    await expect(r.assertNotRevoked('u1', at - 1)).rejects.toMatchObject({ status: 401, code: 'SESSION_REVOKED' });
    await r.assertNotRevoked('u1', at);
    await r.assertNotRevoked('u1', at + 5000);
    await r.assertNotRevoked('u2', 1);
  });

  it('fails closed with 503 when Redis cannot answer', async () => {
    const r = new AccessRevocation(fakeRedis(new Map(), true) as unknown as Redis, config);
    await expect(r.assertNotRevoked('u1', Date.now())).rejects.toMatchObject({ status: 503, code: 'AUTH_UNAVAILABLE' });
  });
});
