import { Body, Controller, Get, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { setAttemptLimitSchema, type AttemptHistory } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { AttemptLimitService } from './attempt-limit.service';

const uuid = new ParseUUIDPipe();

/** Attempt history and attempt limits for managers and admins (spec 5.6). */
@Controller('enrollments')
export class EnrollmentController {
  constructor(private readonly limits: AttemptLimitService) {}

  @RequirePermission('assignment:read')
  @Get(':id/attempts')
  history(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<AttemptHistory> {
    return this.limits.history(actor, id);
  }

  @RequirePermission('attempt:limit')
  @Put(':id/attempt-limit')
  setLimit(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<AttemptHistory> {
    return this.limits.setLimit(actor, meta, id, parse(setAttemptLimitSchema, body));
  }
}
