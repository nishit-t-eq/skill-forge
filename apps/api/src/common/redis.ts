import Redis from 'ioredis';

export const REDIS = Symbol('REDIS');

export function createRedis(url: string, keyPrefix: string): Redis {
  return new Redis(url, { keyPrefix, maxRetriesPerRequest: 2, lazyConnect: false });
}
