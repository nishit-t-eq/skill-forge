import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import {
  matrixMonthQuerySchema,
  matrixOptionsQuerySchema,
  matrixQuerySchema,
  personOverviewQuerySchema,
  type MatrixFilterOptions,
  type MonthlyMatrixResponse,
  type PersonOverview,
} from '@skillforge/shared';
import type { Actor } from '../../common/actor';
import { CurrentActor, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { MatrixPeopleFilter } from './matrix-people-filter';
import { MatrixViewsService } from './matrix-views.service';
import { MatrixService } from './matrix.service';

/** The Weekly Matrix. The resource-sync route that fills it is in the integrations module (ADR-023). */
@Controller()
export class MatrixController {
  constructor(
    private readonly matrix: MatrixService,
    private readonly views: MatrixViewsService,
    private readonly people: MatrixPeopleFilter,
  ) {}

  @RequirePermission('matrix:read')
  @Get('matrix/weekly')
  weekly(@CurrentActor() actor: Actor, @Query() query: unknown) {
    return this.matrix.weekly(actor, parse(matrixQuerySchema, query));
  }

  /** The same people by week, for one month (ADR-035). */
  @RequirePermission('matrix:read')
  @Get('matrix/monthly')
  monthly(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<MonthlyMatrixResponse> {
    return this.views.monthly(actor, parse(matrixMonthQuerySchema, query));
  }

  /** Courses and bundles for the Course / Bundle filter. */
  @RequirePermission('matrix:read')
  @Get('matrix/filter-options')
  filterOptions(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<MatrixFilterOptions> {
    return this.people.options(actor, parse(matrixOptionsQuerySchema, query));
  }

  /** One person's work and learning together, from this week on (ADR-035). */
  @RequirePermission('matrix:read')
  @Get('matrix/people/:userId/overview')
  overview(@CurrentActor() actor: Actor, @Param('userId', new ParseUUIDPipe()) userId: string, @Query() query: unknown): Promise<PersonOverview> {
    return this.views.overview(actor, userId, parse(personOverviewQuerySchema, query).weeks);
  }
}
