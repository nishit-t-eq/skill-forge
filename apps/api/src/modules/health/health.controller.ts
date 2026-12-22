import { Controller, Get, Inject, Res } from '@nestjs/common';
import type Redis from 'ioredis';
import { sql } from 'kysely';
import type { Response } from 'express';
import { Public } from '../../common/decorators';
import { REDIS } from '../../common/redis';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import { VIRUS_SCANNER, type VirusScanner } from '../content/storage/clamav.client';
import { FILE_STORAGE, type FileStorage } from '../content/storage/file-storage';
import { clock } from '../../common/clock';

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
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(VIRUS_SCANNER) private readonly scanner: VirusScanner | null,
  ) {}

  /** 'low' when free space is under STORAGE_MIN_FREE_MB, so uploads are being refused. No numbers on this public route. */
  private async diskSpace(): Promise<'ok' | 'low' | 'unknown'> {
    try {
      const free = await this.storage.freeBytes();
      return free < this.config.STORAGE_MIN_FREE_MB * 1024 * 1024 ? 'low' : 'ok';
    } catch {
      return 'unknown';
    }
  }

  @Public()
  @Get()
  async health(@Res({ passthrough: true }) res: Response) {
    const [mysql, redis, files, diskSpace, virusScanner] = await Promise.all([
      check(() => sql`SELECT 1`.execute(this.db)),
      check(() => this.redis.ping()),
      check(async () => {
        if (!(await this.storage.healthy())) throw new Error('files folder not writable');
      }),
      this.diskSpace(),
      this.scanner ? check(async () => {
        if (!(await this.scanner!.ping())) throw new Error('virus scanner not answering');
      }) : Promise.resolve('off' as const),
    ]);
    const ok = mysql === 'up' && redis === 'up' && files === 'up';
    res.status(ok ? 200 : 503);
    // Low disk space and a scanner that is down (ADR-029) refuse uploads only; everything else works, so
    // neither fails the check. virusScanner is 'off' while CLAMAV_HOST is empty.
    return { status: ok ? 'ok' : 'degraded', checks: { mysql, redis, files }, details: { filesDiskSpace: diskSpace, virusScanner }, time: clock.now().toISOString() };
  }
}
