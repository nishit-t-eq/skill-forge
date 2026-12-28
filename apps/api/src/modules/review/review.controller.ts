import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { gradeInputSchema, returnInputSchema, reviewDecisionSchema, reviewQueueQuerySchema, type ReviewDetail, type ReviewQueueResponse, type ReviewSummary } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { sendPdf } from '../../common/pdf/pdf-sheet';
import { parse } from '../../common/zod';
import { FILE_STORAGE, type FileStorage } from '../content/storage/file-storage';
import { sendDownload } from '../homework/submission-download';
import { ReviewPdfService } from './review-pdf.service';
import { ReviewService } from './review.service';

const uuid = new ParseUUIDPipe();

/**
 * The review queue (spec 5, ADR-024): flagged and voided proctored attempts. Managers decide for their
 * own team, L&D after 3 working days or for people without a manager, and can change decisions;
 * Auditors read decided items. Anyone outside the viewer's scope is not found.
 */
@Controller('reviews')
export class ReviewController {
  constructor(
    private readonly reviews: ReviewService,
    private readonly pdf: ReviewPdfService,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  @RequirePermission('review:read')
  @Get()
  queue(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<ReviewQueueResponse> {
    return this.reviews.queue(actor, parse(reviewQueueQuerySchema, query));
  }

  /** For the menu badge: items waiting for the signed-in person. */
  @RequirePermission('review:read')
  @Get('summary')
  summary(@CurrentActor() actor: Actor): Promise<ReviewSummary> {
    return this.reviews.summary(actor);
  }

  @RequirePermission('review:read')
  @Get(':attemptId')
  detail(@CurrentActor() actor: Actor, @Param('attemptId', uuid) attemptId: string): Promise<ReviewDetail> {
    return this.reviews.detail(actor, attemptId);
  }

  /** The attempt as a PDF with integrity details and decisions, for anyone who may open this review. */
  @RequirePermission('review:read')
  @Get(':attemptId/pdf')
  async summaryPdf(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('attemptId', uuid) attemptId: string, @Res() res: Response): Promise<void> {
    sendPdf(res, await this.pdf.forReviewer(actor, meta, attemptId));
  }

  /** Approve pass, confirm fail, void (optionally giving the attempt back) or add a note; a note is always required. */
  @RequirePermission('review:decide')
  @Post(':attemptId/decision')
  @HttpCode(200)
  decide(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('attemptId', uuid) attemptId: string, @Body() body: unknown): Promise<ReviewDetail> {
    return this.reviews.decide(actor, meta, attemptId, parse(reviewDecisionSchema, body));
  }

  /** Written work (ADR-025): final points per rubric item and feedback; settles an integrity flag in the same step. */
  @RequirePermission('review:decide')
  @Post(':attemptId/grade')
  @HttpCode(200)
  grade(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('attemptId', uuid) attemptId: string, @Body() body: unknown): Promise<ReviewDetail> {
    return this.reviews.grade(actor, meta, attemptId, parse(gradeInputSchema, body));
  }

  /** Homework only: return for changes with feedback; the next attempt starts pre-filled. */
  @RequirePermission('review:decide')
  @Post(':attemptId/return')
  @HttpCode(200)
  returnForChanges(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('attemptId', uuid) attemptId: string, @Body() body: unknown): Promise<ReviewDetail> {
    return this.reviews.returnForChanges(actor, meta, attemptId, parse(returnInputSchema, body));
  }

  /** A Homework hand-in file, as a download only. */
  @RequirePermission('review:read')
  @Get(':attemptId/files/:fileId')
  async file(@CurrentActor() actor: Actor, @Param('attemptId', uuid) attemptId: string, @Param('fileId', uuid) fileId: string, @Res() res: Response): Promise<void> {
    await sendDownload(res, this.storage, await this.reviews.file(actor, attemptId, fileId));
  }
}
