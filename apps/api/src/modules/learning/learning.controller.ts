import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { progressReportSchema, saveAnswerSchema, type LearnerAttempt, type LearnerEnrollment, type ProgressResult } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { NoAuditNeeded } from '../../common/audit-context';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { AttemptService } from './attempt.service';
import { LearningService } from './learning.service';

const uuid = new ParseUUIDPipe();

/** The employee's own courses (spec 5.4). Every route reads or writes only the signed-in employee's enrollments. */
@RequirePermission('learning:self')
@Controller('my')
export class LearningController {
  constructor(
    private readonly learning: LearningService,
    private readonly attempts: AttemptService,
  ) {}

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

  /** Starts a test attempt, or returns the open one. */
  @Post('enrollments/:id/attempts')
  start(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<LearnerAttempt> {
    return this.attempts.start(actor, meta, id);
  }

  @Get('attempts/:id')
  attempt(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<LearnerAttempt> {
    return this.attempts.get(actor, id);
  }

  @NoAuditNeeded('Every saved answer is written to the hash-chained attempt_events history instead')
  @Put('attempts/:id/answers/:questionKey')
  saveAnswer(
    @CurrentActor() actor: Actor,
    @Param('id', uuid) id: string,
    @Param('questionKey', uuid) questionKey: string,
    @Body() body: unknown,
  ): Promise<{ savedAt: string }> {
    return this.attempts.saveAnswer(actor, id, questionKey, parse(saveAnswerSchema, body));
  }

  @Post('attempts/:id/submit')
  @HttpCode(200)
  submit(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<LearnerAttempt> {
    return this.attempts.submit(actor, meta, id);
  }
}
