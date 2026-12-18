import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { saveBundleSchema, type BundleDetail, type BundleSummary, type DeletedBundleItem } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { BundleService } from './bundle.service';

const uuid = new ParseUUIDPipe();

@Controller('bundles')
export class BundleController {
  constructor(private readonly bundles: BundleService) {}

  @RequirePermission('bundle:read')
  @Get()
  list(@CurrentActor() actor: Actor): Promise<BundleSummary[]> {
    return this.bundles.list(actor);
  }

  /** Deleted bundles, for the Archived / Deleted view. Declared before ':id'. */
  @RequirePermission('bundle:manage')
  @Get('deleted')
  deleted(@CurrentActor() actor: Actor): Promise<DeletedBundleItem[]> {
    return this.bundles.listDeleted(actor);
  }

  /** Audited as bundle.restore. */
  @RequirePermission('bundle:manage')
  @Post(':id/restore')
  @HttpCode(200)
  restore(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<BundleDetail> {
    return this.bundles.restore(actor, meta, id);
  }

  @RequirePermission('bundle:read')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<BundleDetail> {
    return this.bundles.get(actor, id);
  }

  @RequirePermission('bundle:manage')
  @Post()
  create(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<BundleDetail> {
    return this.bundles.create(actor, meta, parse(saveBundleSchema, body));
  }

  @RequirePermission('bundle:manage')
  @Put(':id')
  update(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<BundleDetail> {
    return this.bundles.update(actor, meta, id, parse(saveBundleSchema, body));
  }

  @RequirePermission('bundle:manage')
  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<void> {
    return this.bundles.remove(actor, meta, id);
  }
}
