import { Body, Controller, Get, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { setAttemptLimitSchema, type AttemptHistory, type LearningRecord } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { AttemptLimitService } from './attempt-limit.service';
import { LearningRecordService } from './learning-record.service';

const uuid = new ParseUUIDPipe();

/** Attempt history and attempt limits for managers and admins (spec 5.6). */
@Controller('enrollments')
export class EnrollmentController {
  constructor(
    private readonly limits: AttemptLimitService,
    private readonly records: LearningRecordService,
  ) {}

  /** Flashcards and Guided Learning progress, checkpoint tries and reflections (spec Part 3 section 5.3). */
  @RequirePermission('assignment:read')
  @Get(':id/learning-record')
  learningRecord(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<LearningRecord> {
    return this.records.record(actor, id);
  }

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
