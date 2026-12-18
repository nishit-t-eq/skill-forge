import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Res } from '@nestjs/common';
import { retentionPreviewSchema, retentionPurgeSchema, type PurgeJobItem, type RetentionOverview, type RetentionPreview } from '@skillforge/shared';
import type { Response } from 'express';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, RateLimited, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { RetentionService } from './retention.service';

const uuid = new ParseUUIDPipe();

/** Data retention console (ADR-022). `retention:purge` is held by Super Admins only. */
@Controller('retention')
@RequirePermission('retention:purge')
export class RetentionController {
  constructor(private readonly retention: RetentionService) {}

  @Get()
  overview(@CurrentActor() actor: Actor): Promise<RetentionOverview> {
    return this.retention.overview(actor);
  }

  /** Step 1: counts only, nothing is deleted. Audited as retention.preview. */
  @Post('preview')
  @HttpCode(200)
  preview(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<RetentionPreview> {
    return this.retention.preview(actor, meta, parse(retentionPreviewSchema, body));
  }

  /** Steps 2 and 3: phrase, tick box and password, then the job is queued for the worker. */
  @Post('purge')
  @RateLimited('retention-purge')
  @HttpCode(202)
  purge(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<PurgeJobItem> {
    return this.retention.startPurge(actor, meta, parse(retentionPurgeSchema, body));
  }

  @Get('jobs/:id/receipt')
  async receipt(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Res() res: Response): Promise<void> {
    const receipt = await this.retention.receipt(actor, id);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="purge-receipt-${receipt.cutoffDate}-${id.slice(0, 8)}.json"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).send(`${JSON.stringify(receipt, null, 2)}\n`);
  }

  /** The archive of a purge. Audited as retention.archive_download. */
  @Get('jobs/:id/archive')
  async archive(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Res() res: Response): Promise<void> {
    const file = await this.retention.archive(actor, meta, id);
    res.status(200);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Length', String(file.size));
    res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    file.stream.on('error', () => res.destroy());
    file.stream.pipe(res);
  }
}
