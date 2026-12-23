import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import {
  cancelAssignmentSchema,
  changeAssignmentSchema,
  completeAssignmentSchema,
  listAssignmentsQuerySchema,
  reassignAssignmentSchema,
  type AssignmentActionResult,
  type AssignmentFilterOptions,
  type AssignmentListResponse,
} from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { AssignmentActionsService } from './assignment-actions.service';

const uuid = new ParseUUIDPipe();

/**
 * The Assignments page (ADR-030 item 3). Reading needs `assignment:read`; the actions need
 * `assignment:create` (the permission that assigns) and act only on people in the viewer's scope;
 * mark complete is for L&D Admins and Super Admins with company-wide scope. Anyone else's assignment
 * is not found.
 */
@Controller('assignments')
export class AssignmentActionsController {
  constructor(private readonly actions: AssignmentActionsService) {}

  @RequirePermission('assignment:read')
  @Get()
  list(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<AssignmentListResponse> {
    return this.actions.list(actor, parse(listAssignmentsQuerySchema, query));
  }

  /** People, managers, departments, bundles and courses for the filters and the reassign picker. */
  @RequirePermission('assignment:read')
  @Get('filter-options')
  filterOptions(@CurrentActor() actor: Actor): Promise<AssignmentFilterOptions> {
    return this.actions.filterOptions(actor);
  }

  @RequirePermission('assignment:create')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<AssignmentActionResult> {
    return this.actions.cancel(actor, id, parse(cancelAssignmentSchema, body), meta);
  }

  @RequirePermission('assignment:create')
  @Post(':id/change')
  @HttpCode(200)
  change(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<AssignmentActionResult> {
    return this.actions.change(actor, id, parse(changeAssignmentSchema, body), meta);
  }

  @RequirePermission('assignment:create')
  @Post(':id/reassign')
  @HttpCode(200)
  reassign(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<AssignmentActionResult> {
    return this.actions.reassign(actor, id, parse(reassignAssignmentSchema, body), meta);
  }

  @RequirePermission('assignment:create')
  @Post(':id/complete')
  @HttpCode(200)
  complete(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<AssignmentActionResult> {
    return this.actions.complete(actor, id, parse(completeAssignmentSchema, body), meta);
  }
}
