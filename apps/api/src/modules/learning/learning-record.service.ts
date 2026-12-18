import { Inject, Injectable } from '@nestjs/common';
import { deckSummary, stepStatuses, type LearningRecord } from '@skillforge/shared';
import type { Actor } from '../../common/actor';
import { AppError } from '../../common/errors';
import { DB } from '../../db/database';
import { CertificateService } from '../certificates/certificate.service';
import { ScopeService } from '../iam/scope.service';
import { LearningService } from './learning.service';

/**
 * What a manager, L&D Admin, Super Admin or Auditor sees of an employee's Flashcards or Guided Learning
 * course (spec Part 3 section 5.3). Managers see only their team; anyone out of scope is reported as
 * not found, like attempt history.
 */
@Injectable()
export class LearningRecordService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly scope: ScopeService,
    private readonly learning: LearningService,
    private readonly certificates: CertificateService,
  ) {}

  async record(actor: Actor, enrollmentId: string): Promise<LearningRecord> {
    const owner = await this.db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .select(['a.assignee_id'])
      .where('e.id', '=', enrollmentId)
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!owner || !(await this.scope.canActOnUser(actor, owner.assignee_id))) throw AppError.notFound('Enrollment');
    const e = await this.learning.enrollment(null, enrollmentId);

    let flashcards: LearningRecord['flashcards'] = null;
    if (e.version.flashcards) {
      const deck = e.version.flashcards;
      const [states, sessions] = await Promise.all([
        this.learning.cardStates(e.id, this.db),
        this.db
          .selectFrom('flashcard_sessions')
          .select((eb) => [eb.fn.countAll<number>().as('n'), eb.fn.max('started_at').as('last')])
          .where('enrollment_id', '=', e.id)
          .executeTakeFirst(),
      ]);
      const inDeck = deck.cards.flatMap((c) => {
        const s = states.get(c.key);
        return s ? [s] : [];
      });
      const summary = deckSummary(deck.cards.length, inDeck.filter((s) => s.learned).length, deck.masteryPct);
      const times = [
        ...inDeck.flatMap((s) => (s.lastAnsweredAt ? [Date.parse(s.lastAnsweredAt)] : [])),
        ...(sessions?.last ? [new Date(sessions.last).getTime()] : []),
      ];
      flashcards = {
        total: summary.total,
        learned: summary.learned,
        needed: summary.needed,
        sessions: Number(sessions?.n ?? 0),
        totalAnswers: inDeck.reduce((n, s) => n + s.timesAnswered, 0),
        lastActivityAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
      };
    }

    let guided: LearningRecord['guided'] = null;
    if (e.version.steps) {
      const steps = e.version.steps;
      const [rows, tries] = await Promise.all([
        this.learning.stepRows(e.id, this.db),
        this.db
          .selectFrom('guided_checkpoint_tries')
          .select(['step_key', 'score', 'passed', 'submitted_at'])
          .where('enrollment_id', '=', e.id)
          .orderBy('submitted_at')
          .orderBy('id')
          .execute(),
      ]);
      const done = new Set(rows.filter((r) => r.status === 'DONE').map((r) => r.stepKey));
      const statuses = stepStatuses(
        steps.map((s) => s.key),
        done,
      );
      guided = {
        steps: steps.map((s, i) => {
          const row = rows.find((r) => r.stepKey === s.key);
          return {
            key: s.key,
            type: s.type,
            title: s.title,
            status: statuses[i]!,
            completedAt: row?.status === 'DONE' && row.completedAt ? row.completedAt.toISOString() : null,
            tries: tries
              .filter((t) => t.step_key === s.key)
              .map((t) => ({ score: Number(t.score), passed: !!t.passed, at: new Date(t.submitted_at).toISOString() })),
            reflection: s.type === 'REFLECTION' ? (row?.reflection ?? null) : null,
          };
        }),
      };
    }
    const certificate = await this.certificates.forEnrollment(e.id);
    return { enrollmentId: e.id, moduleType: e.version.moduleType, flashcards, guided, certificate };
  }
}
