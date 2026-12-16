import { Body, Controller, Get, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { workPatternSchema } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { todayUtc } from '../matrix/matrix.service';
import { WorkPatternService } from './work-pattern.service';

/** Per-employee working hours (ADR-009). */
@Controller('users/:id')
export class WorkPatternController {
  constructor(private readonly patterns: WorkPatternService) {}

  @RequirePermission('user:read')
  @Get('work-patterns')
  list(@CurrentActor() actor: Actor, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.patterns.list(actor, id, todayUtc());
  }

  @RequirePermission('user:manage')
  @Put('work-pattern')
  set(@CurrentActor() actor: Actor, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown, @ReqMeta() meta: RequestMeta) {
    return this.patterns.set(actor, id, parse(workPatternSchema, body), meta);
  }
}
