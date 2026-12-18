import { Controller, Get, Query } from '@nestjs/common';
import { matrixQuerySchema } from '@skillforge/shared';
import type { Actor } from '../../common/actor';
import { CurrentActor, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { MatrixService } from './matrix.service';

/** The Weekly Matrix. The resource-sync route that fills it is in the integrations module (ADR-023). */
@Controller()
export class MatrixController {
  constructor(private readonly matrix: MatrixService) {}

  @RequirePermission('matrix:read')
  @Get('matrix/weekly')
  weekly(@CurrentActor() actor: Actor, @Query() query: unknown) {
    return this.matrix.weekly(actor, parse(matrixQuerySchema, query));
  }
}
