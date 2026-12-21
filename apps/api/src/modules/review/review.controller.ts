import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { reviewDecisionSchema, reviewQueueQuerySchema, type ReviewDetail, type ReviewQueueResponse, type ReviewSummary } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { ReviewService } from './review.service';

const uuid = new ParseUUIDPipe();

/**
 * The review queue (spec 5, ADR-024): flagged and voided proctored attempts. Managers decide for their
 * own team, L&D after 3 working days or for people without a manager, and can change decisions;
 * Auditors read decided items. Anyone outside the viewer's scope is not found.
 */
@Controller('reviews')
export class ReviewController {
  constructor(private readonly reviews: ReviewService) {}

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

  /** Approve pass, confirm fail, void (optionally giving the attempt back) or add a note; a note is always required. */
  @RequirePermission('review:decide')
  @Post(':attemptId/decision')
  @HttpCode(200)
  decide(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('attemptId', uuid) attemptId: string, @Body() body: unknown): Promise<ReviewDetail> {
    return this.reviews.decide(actor, meta, attemptId, parse(reviewDecisionSchema, body));
  }
}
