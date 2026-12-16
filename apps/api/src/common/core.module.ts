import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import type Redis from 'ioredis';
import { CONFIG, type AppConfig } from '../config/config';
import { createDatabase, DB } from '../db/database';
import { createRedis, REDIS } from './redis';
import { UnitOfWork } from './unit-of-work';

@Global()
@Module({})
export class CoreModule implements OnApplicationShutdown {
  constructor(
    @Inject(DB) private readonly db: DB,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  static forConfig(config: AppConfig) {
    return {
      module: CoreModule,
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: DB, useFactory: () => createDatabase(config.DATABASE_URL, config.DB_POOL_SIZE) },
        { provide: REDIS, useFactory: () => createRedis(config.REDIS_URL, config.REDIS_KEY_PREFIX) },
        UnitOfWork,
      ],
      exports: [CONFIG, DB, REDIS, UnitOfWork],
    };
  }

  async onApplicationShutdown() {
    await this.db.destroy();
    this.redis.disconnect();
  }
}
