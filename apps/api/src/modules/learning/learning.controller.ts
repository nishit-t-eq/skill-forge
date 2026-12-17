import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { progressReportSchema, type LearnerEnrollment, type ProgressResult } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { NoAuditNeeded } from '../../common/audit-context';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { LearningService } from './learning.service';

const uuid = new ParseUUIDPipe();

/** The employee's own courses (spec 5.4). Every route reads or writes only the signed-in employee's enrollments. */
@RequirePermission('learning:self')
@Controller('my')
export class LearningController {
  constructor(private readonly learning: LearningService) {}

  @Get('enrollments/:id')
  view(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<LearnerEnrollment> {
    return this.learning.view(actor, id);
  }

  @NoAuditNeeded('Viewing progress arrives every 15 seconds and is kept in asset_progress; completing a course is audited')
  @Post('enrollments/:id/progress')
  @HttpCode(200)
  progress(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<ProgressResult> {
    return this.learning.report(actor, meta, id, parse(progressReportSchema, body));
  }
}
