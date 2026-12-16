import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { matrixQuerySchema, resourceSyncSchema } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { MatrixService } from './matrix.service';
import { ResourceSyncService } from './resource-sync.service';

@Controller()
export class MatrixController {
  constructor(
    private readonly matrix: MatrixService,
    private readonly resourceSync: ResourceSyncService,
  ) {}

  @RequirePermission('matrix:read')
  @Get('matrix/weekly')
  weekly(@CurrentActor() actor: Actor, @Query() query: unknown) {
    return this.matrix.weekly(actor, parse(matrixQuerySchema, query));
  }

  @RequirePermission('integration:resource-sync')
  @Post('integrations/resource-sync')
  @HttpCode(200)
  sync(@CurrentActor() actor: Actor, @Body() body: unknown, @ReqMeta() meta: RequestMeta) {
    return this.resourceSync.sync(actor, parse(resourceSyncSchema, body), meta);
  }
}
