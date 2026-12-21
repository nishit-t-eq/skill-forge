import { Inject, Injectable } from '@nestjs/common';
import {
  applyAnswer,
  newCardState,
  pickSession,
  type FlashcardAnswerInput,
  type FlashcardAnswerResult,
  type FlashcardSessionResponse,
  type LearnerFlashcard,
} from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import { LearningService, type EnrollmentRow } from './learning.service';
import { clock } from '../../common/clock';

/**
 * Flashcard sessions and answers (spec Part 3 section 4.2, ADR-017). The server chooses the cards and
 * keeps the Leitner state; the screen only shows them. Answers are kept in `flashcard_progress`, not the
 * audit log; passing the course is audited through the usual completion path.
 */
@Injectable()
export class FlashcardService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly learning: LearningService,
  ) {}

  async session(actor: Actor, meta: RequestMeta, id: string): Promise<FlashcardSessionResponse> {
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const e = await this.learning.enrollment(actor, id, ctx.tx, true);
      const deck = this.deckOf(e);
      const items = await this.learning.items(e, ctx.tx);
      const states = await this.learning.cardStates(e.id, ctx.tx);
      const summary = this.learning.flashcardSummary(e, items, states);
      if (summary.lockedReason) throw AppError.conflict('FLASHCARDS_LOCKED', summary.lockedReason);
      const keys = pickSession(
        deck.cards.map((c) => c.key),
        states,
        deck.cardsPerSession,
      );
      const byKey = new Map(deck.cards.map((c) => [c.key, c]));
      const cards = keys.map((k): LearnerFlashcard => {
        const c = byKey.get(k)!;
        return { key: c.key, front: c.front, back: c.back, hint: c.hint, imageAssetId: c.imageAssetId };
      });
      await ctx.tx
        .insertInto('flashcard_sessions')
        .values({ id: newId(), tenant_id: e.tenantId, enrollment_id: e.id, card_count: cards.length, started_at: clock.now() })
        .execute();
      if (e.status === 'NOT_STARTED') {
        await ctx.tx.updateTable('enrollments').set({ status: 'IN_PROGRESS', started_at: clock.now() }).where('id', '=', e.id).execute();
      }
      return { cards, summary };
    });
  }

  async answer(actor: Actor, meta: RequestMeta, id: string, input: FlashcardAnswerInput): Promise<FlashcardAnswerResult> {
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const e = await this.learning.enrollment(actor, id, ctx.tx, true);
      const deck = this.deckOf(e);
      if (!deck.cards.some((c) => c.key === input.cardKey)) throw AppError.notFound('Card');
      const items = await this.learning.items(e, ctx.tx);
      const before = await this.learning.cardStates(e.id, ctx.tx, true);
      const locked = this.learning.flashcardSummary(e, items, before).lockedReason;
      if (locked) throw AppError.conflict('FLASHCARDS_LOCKED', locked);

      const now = clock.now();
      const next = applyAnswer(before.get(input.cardKey) ?? newCardState(input.cardKey), input.answer, now);
      const values = {
        box: next.box,
        streak: next.streak,
        learned: next.learned,
        times_answered: next.timesAnswered,
        times_known: next.timesKnown,
        last_answer: next.lastAnswer,
        last_answered_at: now,
      };
      await ctx.tx
        .insertInto('flashcard_progress')
        .values({ tenant_id: e.tenantId, enrollment_id: e.id, card_key: input.cardKey, ...values })
        .onDuplicateKeyUpdate(values)
        .execute();
      const settled = await this.learning.settle(ctx, e, now);
      const states = new Map(before).set(input.cardKey, next);
      return {
        card: { cardKey: next.cardKey, box: next.box, streak: next.streak, learned: next.learned },
        summary: this.learning.flashcardSummary(e, items, states),
        status: settled.status,
        progressPct: settled.progressPct,
        completed: settled.completed,
      };
    });
  }

  private deckOf(e: EnrollmentRow) {
    if (!e.version.flashcards) throw AppError.notFound('Flashcards');
    return e.version.flashcards;
  }
}
