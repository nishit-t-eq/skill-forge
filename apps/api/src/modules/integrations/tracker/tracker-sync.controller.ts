import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { trackerBackfillSchema, trackerLocalAccountSchema, type TrackerSyncOverview } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../../common/decorators';
import { parse } from '../../../common/zod';
import { TrackerSyncService } from './tracker-sync.service';

/** Resource tracker sync status and controls (ADR-033, ADR-034). Super Admins for the whole company. */
@Controller('tracker-sync')
@RequirePermission('integration:manage')
export class TrackerSyncController {
  constructor(private readonly service: TrackerSyncService) {}

  @Get()
  overview(@CurrentActor() actor: Actor): Promise<TrackerSyncOverview> {
    return this.service.overview(actor);
  }

  /** Starts a run of the full window in the background (202); the run is audited as tracker_sync.run when it ends. */
  @Post('sync-now')
  @HttpCode(202)
  syncNow(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta): Promise<{ runId: string; status: 'RUNNING' }> {
    return this.service.syncNow(actor, meta);
  }

  @Post('pause')
  @HttpCode(204)
  async pause(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta): Promise<void> {
    await this.service.setPaused(actor, true, meta);
  }

  /** Also clears a refused key and a rate-limit wait, so the next minute tries again. */
  @Post('resume')
  @HttpCode(204)
  async resume(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta): Promise<void> {
    await this.service.setPaused(actor, false, meta);
  }

  @Post('adopt-holidays')
  @HttpCode(204)
  async adoptHolidays(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta): Promise<void> {
    await this.service.adoptHolidays(actor, meta);
  }

  @Post('backfill')
  @HttpCode(200)
  backfill(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<{ from: string; until: string }> {
    return this.service.startBackfill(actor, parse(trackerBackfillSchema, body).overwrite, meta);
  }

  /** The next Sync now applies even if the safety brake would stop it. */
  @Post('apply-braked')
  @HttpCode(204)
  async applyBraked(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta): Promise<void> {
    await this.service.applyBrakedOnce(actor, meta);
  }

  @Put('local-accounts')
  localAccount(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<TrackerSyncOverview['localAccounts']> {
    const input = parse(trackerLocalAccountSchema, body);
    return this.service.setLocalAccount(actor, input.email, input.local, meta);
  }
}
