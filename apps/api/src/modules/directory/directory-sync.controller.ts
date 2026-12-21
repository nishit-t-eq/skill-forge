import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import {
  directoryOrgUnitLinkSchema,
  directorySyncApplySchema,
  type DirectoryDepartment,
  type DirectorySyncApplyResult,
  type DirectorySyncOverview,
  type DirectorySyncPreview,
} from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { DirectorySyncService } from './directory-sync.service';

/** Google Directory sync (ADR-027). Off unless a server admin turns it on in the settings file. */
@Controller('directory-sync')
@RequirePermission('user:manage')
export class DirectorySyncController {
  constructor(private readonly sync: DirectorySyncService) {}

  @Get()
  overview(@CurrentActor() actor: Actor): Promise<DirectorySyncOverview> {
    return this.sync.overview(actor);
  }

  /** Sync now: reads the directory and stores a preview. Audited as directory_sync.preview. */
  @Post('preview')
  @HttpCode(200)
  preview(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta): Promise<DirectorySyncPreview> {
    return this.sync.preview(actor, meta);
  }

  @Post('apply')
  @HttpCode(200)
  apply(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<DirectorySyncApplyResult> {
    const input = parse(directorySyncApplySchema, body);
    return this.sync.apply(actor, input.runId, input.previewToken, meta);
  }

  @Put('org-units')
  linkOrgUnit(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<DirectoryDepartment[]> {
    return this.sync.linkOrgUnit(actor, parse(directoryOrgUnitLinkSchema, body), meta);
  }
}
