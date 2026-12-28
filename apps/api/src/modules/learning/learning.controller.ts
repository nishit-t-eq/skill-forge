import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Put, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  checkpointTrySchema,
  examHeartbeatSchema,
  examTakeoverSchema,
  type ExamTakeoverResult,
  integrityEventBatchSchema,
  startAttemptSchema,
  type ExamHeartbeatResult,
  itemKeySchema,
  flashcardAnswerSchema,
  progressReportSchema,
  reflectionSchema,
  saveAnswerSchema,
  HOMEWORK_QUESTION_KEY,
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
import { sendPdf } from '../../common/pdf/pdf-sheet';
import { parse } from '../../common/zod';
import { AttemptPdfService } from './attempt-pdf.service';
import { AttemptService } from './attempt.service';
import { FlashcardService } from './flashcard.service';
import { GuidedService } from './guided.service';
import { LearningService } from './learning.service';
import { ProctoringService, SESSION_HEADER } from './proctoring.service';

const uuid = new ParseUUIDPipe();

/** Card and step keys: 8 to 40 lowercase letters, digits or hyphens. */
const stepKey = {
  transform(value: string): string {
    if (!itemKeySchema.safeParse(value).success) throw AppError.notFound('Step');
    return value;
  },
};

/** A question key: a bank question's id, or "homework" for a Homework's single answer (ADR-025). */
const questionKeyPipe = {
  transform(value: string): string {
    if (value === HOMEWORK_QUESTION_KEY || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return value;
    throw AppError.notFound('Question');
  },
};

/** The employee's own courses (spec 5.4). Every route reads or writes only the signed-in employee's enrollments. */
@RequirePermission('learning:self')
@Controller('my')
export class LearningController {
  constructor(
    private readonly learning: LearningService,
    private readonly attempts: AttemptService,
    private readonly attemptPdf: AttemptPdfService,
    private readonly flashcards: FlashcardService,
    private readonly guided: GuidedService,
    private readonly proctoring: ProctoringService,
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

  /**
   * Starts a test attempt, or returns the open one. A proctored exam needs `sessionId` (the tab's exam
   * session) and a desktop or laptop (ADR-024).
   */
  @Post('enrollments/:id/attempts')
  start(
    @CurrentActor() actor: Actor,
    @ReqMeta() meta: RequestMeta,
    @Param('id', uuid) id: string,
    @Body() body: unknown,
    @Headers('sec-ch-ua-mobile') chUaMobile?: string,
  ): Promise<LearnerAttempt> {
    return this.attempts.start(actor, meta, id, parse(startAttemptSchema, body ?? {}), { chUaMobile: chUaMobile ?? null });
  }

  @Get('attempts/:id')
  attempt(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<LearnerAttempt> {
    return this.attempts.get(actor, id);
  }

  /** One finished attempt as a PDF: what the result page says, without questions and answers. */
  @Get('attempts/:id/pdf')
  async attemptSummaryPdf(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Res() res: Response): Promise<void> {
    sendPdf(res, await this.attemptPdf.mine(actor, meta, id));
  }

  @NoAuditNeeded('Every saved answer is written to the hash-chained attempt_events history instead')
  @Put('attempts/:id/answers/:questionKey')
  saveAnswer(
    @CurrentActor() actor: Actor,
    @Param('id', uuid) id: string,
    @Param('questionKey', questionKeyPipe) questionKey: string,
    @Body() body: unknown,
    @ReqMeta() meta: RequestMeta,
    @Headers(SESSION_HEADER) session?: string,
  ): Promise<{ savedAt: string }> {
    return this.attempts.saveAnswer(actor, id, questionKey, parse(saveAnswerSchema, body), session, meta);
  }

  @Post('attempts/:id/submit')
  @HttpCode(200)
  submit(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Headers(SESSION_HEADER) session?: string): Promise<LearnerAttempt> {
    return this.attempts.submit(actor, meta, id, session);
  }

  // ---- Proctored exams (ADR-024) ----

  /** Keeps this tab's hold on a proctored exam; another live tab gets 409 DUPLICATE_SESSION. */
  @NoAuditNeeded('Sent every 15 seconds during a proctored exam; the lock lives in Redis and violations go to the hash-chained attempt_events')
  @Post('attempts/:id/heartbeat')
  @HttpCode(200)
  heartbeat(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<ExamHeartbeatResult> {
    return this.proctoring.heartbeat(actor, meta, id, parse(examHeartbeatSchema, body));
  }

  /**
   * "Continue here" (ADR-029): moves the caller's own proctored exam to this tab at once. The tab that had
   * it gets 409 EXAM_MOVED on its next heartbeat or save. Audited when the exam really moved.
   */
  @Post('attempts/:id/take-over')
  @HttpCode(200)
  takeOver(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<ExamTakeoverResult> {
    return this.proctoring.takeOver(actor, meta, id, parse(examTakeoverSchema, body));
  }

  /** Recorded exam events, in batches. Always 204: nothing is said about attempts that are closed or not the caller's. */
  @NoAuditNeeded('Exam events arrive in frequent batches and are stored in the hash-chained attempt_events history, which is the evidence')
  @Post('attempts/:id/events')
  @HttpCode(204)
  async events(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<void> {
    await this.proctoring.ingest(actor, meta, id, parse(integrityEventBatchSchema, body));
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
