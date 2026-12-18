import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import {
  checkpointTrySchema,
  itemKeySchema,
  flashcardAnswerSchema,
  progressReportSchema,
  reflectionSchema,
  saveAnswerSchema,
  type FlashcardAnswerResult,
  type FlashcardSessionResponse,
  type LearnerAttempt,
  type LearnerEnrollment,
  type LearnerStepDetail,
  type ProgressResult,
  type StepResult,
} from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { NoAuditNeeded } from '../../common/audit-context';
import { AppError } from '../../common/errors';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { AttemptService } from './attempt.service';
import { FlashcardService } from './flashcard.service';
import { GuidedService } from './guided.service';
import { LearningService } from './learning.service';

const uuid = new ParseUUIDPipe();

/** Card and step keys: 8 to 40 lowercase letters, digits or hyphens. */
const stepKey = {
  transform(value: string): string {
    if (!itemKeySchema.safeParse(value).success) throw AppError.notFound('Step');
    return value;
  },
};

/** The employee's own courses (spec 5.4). Every route reads or writes only the signed-in employee's enrollments. */
@RequirePermission('learning:self')
@Controller('my')
export class LearningController {
  constructor(
    private readonly learning: LearningService,
    private readonly attempts: AttemptService,
    private readonly flashcards: FlashcardService,
    private readonly guided: GuidedService,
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

  // ---- Flashcards (spec Part 3 section 4.2) ----

  @NoAuditNeeded('Starting a session only records a count in flashcard_sessions; completing a course is audited')
  @Post('enrollments/:id/flashcards/session')
  @HttpCode(200)
  flashcardSession(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<FlashcardSessionResponse> {
    return this.flashcards.session(actor, meta, id);
  }

  @NoAuditNeeded('Card answers are kept in flashcard_progress (ADR-017); completing a course is audited')
  @Post('enrollments/:id/flashcards/answers')
  @HttpCode(200)
  flashcardAnswer(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<FlashcardAnswerResult> {
    return this.flashcards.answer(actor, meta, id, parse(flashcardAnswerSchema, body));
  }

  // ---- Guided Learning (spec Part 3 section 5.2) ----

  @Get('enrollments/:id/steps/:key')
  step(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Param('key', stepKey) key: string): Promise<LearnerStepDetail> {
    return this.guided.step(actor, id, key);
  }

  @Post('enrollments/:id/steps/:key/done')
  @HttpCode(200)
  stepDone(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Param('key', stepKey) key: string): Promise<StepResult> {
    return this.guided.done(actor, meta, id, key);
  }

  @Post('enrollments/:id/steps/:key/checkpoint')
  @HttpCode(200)
  checkpoint(
    @CurrentActor() actor: Actor,
    @ReqMeta() meta: RequestMeta,
    @Param('id', uuid) id: string,
    @Param('key', stepKey) key: string,
    @Body() body: unknown,
  ): Promise<StepResult> {
    return this.guided.checkpoint(actor, meta, id, key, parse(checkpointTrySchema, body));
  }

  @Post('enrollments/:id/steps/:key/reflection')
  @HttpCode(200)
  reflection(
    @CurrentActor() actor: Actor,
    @ReqMeta() meta: RequestMeta,
    @Param('id', uuid) id: string,
    @Param('key', stepKey) key: string,
    @Body() body: unknown,
  ): Promise<StepResult> {
    return this.guided.reflection(actor, meta, id, key, parse(reflectionSchema, body));
  }
}
