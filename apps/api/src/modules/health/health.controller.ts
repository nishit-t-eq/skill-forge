import { Controller, Get, Inject, Res } from '@nestjs/common';
import type Redis from 'ioredis';
import { sql } from 'kysely';
import type { Response } from 'express';
import { Public } from '../../common/decorators';
import { REDIS } from '../../common/redis';
import { DB } from '../../db/database';
import { FILE_STORAGE, type FileStorage } from '../content/storage/file-storage';

async function check(fn: () => Promise<unknown>): Promise<'up' | 'down'> {
  try {
    await Promise.race([fn(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000))]);
    return 'up';
  } catch {
    return 'down';
  }
}

@Controller('health')
export class HealthController {
  constructor(
    @Inject(DB) private readonly db: DB,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  @Public()
  @Get()
  async health(@Res({ passthrough: true }) res: Response) {
    const [mysql, redis, files] = await Promise.all([
      check(() => sql`SELECT 1`.execute(this.db)),
      check(() => this.redis.ping()),
      check(async () => {
        if (!(await this.storage.healthy())) throw new Error('files folder not writable');
      }),
    ]);
    const ok = mysql === 'up' && redis === 'up' && files === 'up';
    res.status(ok ? 200 : 503);
    return { status: ok ? 'ok' : 'degraded', checks: { mysql, redis, files }, time: new Date().toISOString() };
  }
}
