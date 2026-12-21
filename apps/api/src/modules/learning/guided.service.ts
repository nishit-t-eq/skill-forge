import { Inject, Injectable } from '@nestjs/common';
import {
  GUIDED_LIMITS,
  gradeCheckpoint,
  mulberry32,
  seedNumber,
  shuffled,
  type CheckpointTryInput,
  type FrozenCheckpointStep,
  type FrozenGuidedStep,
  type LearnerCheckpointTry,
  type LearnerQuestion,
  type LearnerStepDetail,
  type ReflectionInput,
  type StepResult,
} from '@skillforge/shared';
import type { Kysely } from 'kysely';
import { randomBytes } from 'node:crypto';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork, type UowContext } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { Database } from '../../db/types';
import { LearningService, type EnrollmentRow, type StepRow } from './learning.service';
import { clock } from '../../common/clock';

/**
 * Guided Learning steps for the learner (spec Part 3 section 5.2, ADR-017). Steps open one at a time,
 * and the server checks the order on every call. Checkpoint answers are graded here; the learner gets
 * the score and which questions were wrong, never the correct answers.
 */
@Injectable()
export class GuidedService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly learning: LearningService,
  ) {}

  async step(actor: Actor, id: string, key: string): Promise<LearnerStepDetail> {
    const e = await this.learning.enrollment(actor, id);
    const { step, index } = this.find(e, key);
    const rows = await this.learning.stepRows(e.id, this.db);
    this.learning.assertOpen(e, rows, index);
    const status = this.learning.stepList(e, rows)[index]!;
    const row = rows.find((r) => r.stepKey === key);
    const base = { key: step.key, title: step.title, status: status.status, completedAt: status.completedAt };

    if (step.type === 'READING') {
      let file: Extract<LearnerStepDetail, { type: 'READING' }>['file'] = null;
      if (step.assetId) {
        const items = await this.learning.items({ ...e, version: { ...e.version, items: [{ assetId: step.assetId, role: 'PRIMARY', requiredPct: step.requiredPct }] } }, this.db);
        const item = items[0];
        if (item) {
          file = {
            assetId: item.assetId,
            name: item.name,
            kind: item.kind,
            requiredPct: item.requiredPct,
            percent: item.percent,
            pageCount: item.pageCount,
            durationSeconds: item.durationSeconds,
          };
        }
      }
      return { ...base, type: 'READING', bodyMd: step.bodyMd, file };
    }
    if (step.type === 'CHECKPOINT') {
      return {
        ...base,
        type: 'CHECKPOINT',
        passPct: step.passPct,
        questions: this.learnerQuestions(step),
        tries: row?.tries ?? 0,
        bestScore: row?.bestScore ?? null,
        lastTry: await this.lastTry(this.db, e.id, key),
      };
    }
    return {
      ...base,
      type: 'REFLECTION',
      prompt: step.prompt,
      minChars: step.minChars,
      maxChars: GUIDED_LIMITS.answer,
      answer: row?.reflection ?? null,
    };
  }

  /** "Done reading" on a text Reading step. File steps finish through viewing progress instead. */
  async done(actor: Actor, meta: RequestMeta, id: string, key: string): Promise<StepResult> {
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const { e, step, row } = await this.openStep(ctx, actor, id, key);
      if (step.type !== 'READING' || step.assetId)
        throw AppError.unprocessable('NOT_A_TEXT_STEP', 'Only a text Reading step is marked done this way.');
      const now = clock.now();
      if (row?.status !== 'DONE') await this.learning.markStepDone(ctx, e, step, now, {});
      return this.result(ctx, e, now, true);
    });
  }

  async checkpoint(actor: Actor, meta: RequestMeta, id: string, key: string, input: CheckpointTryInput): Promise<StepResult> {
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const { e, step, row } = await this.openStep(ctx, actor, id, key);
      if (step.type !== 'CHECKPOINT') throw AppError.unprocessable('NOT_A_CHECKPOINT', 'This step has no questions.');
      const known = new Set(step.questions.map((q) => q.key));
      const unknown = Object.keys(input.answers).filter((k) => !known.has(k));
      if (unknown.length > 0) throw AppError.unprocessable('UNKNOWN_QUESTION', 'Some answers are for questions that are not in this step.');

      const grade = gradeCheckpoint(step.questions, input.answers, step.passPct);
      const now = clock.now();
      const tries = (row?.tries ?? 0) + 1;
      const best = Math.max(row?.bestScore ?? 0, grade.score);
      await ctx.tx
        .insertInto('guided_checkpoint_tries')
        .values({
          id: newId(),
          tenant_id: e.tenantId,
          enrollment_id: e.id,
          step_key: key,
          answers: JSON.stringify(input.answers),
          score: grade.score,
          passed: grade.passed,
          wrong_keys: JSON.stringify(grade.wrongKeys),
          submitted_at: now,
        })
        .execute();
      await ctx.tx
        .insertInto('guided_step_progress')
        .values({ tenant_id: e.tenantId, enrollment_id: e.id, step_key: key, status: 'IN_PROGRESS', tries, best_score: best })
        .onDuplicateKeyUpdate({ tries, best_score: best })
        .execute();
      // The audit entry has the score, never the answers.
      await ctx.audit({
        action: 'guided.checkpoint_try',
        resourceType: 'enrollment',
        resourceId: e.id,
        details: { stepKey: key, stepTitle: step.title, tryNumber: tries, score: grade.score, passed: grade.passed, courseId: e.course.id },
      });
      if (grade.passed && row?.status !== 'DONE') await this.learning.markStepDone(ctx, e, step, now, {});
      const out = await this.result(ctx, e, now, grade.passed || row?.status === 'DONE');
      return { ...out, try: { score: grade.score, passed: grade.passed, wrongKeys: grade.wrongKeys, at: now.toISOString() } };
    });
  }

  async reflection(actor: Actor, meta: RequestMeta, id: string, key: string, input: ReflectionInput): Promise<StepResult> {
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const { e, step, row } = await this.openStep(ctx, actor, id, key);
      if (step.type !== 'REFLECTION') throw AppError.unprocessable('NOT_A_REFLECTION', 'This step is not a reflection.');
      if (row?.status === 'DONE') throw AppError.conflict('ALREADY_SUBMITTED', 'You have already submitted this reflection.');
      if (input.text.length < step.minChars) {
        throw AppError.unprocessable('TOO_SHORT', `Write at least ${step.minChars} characters (you have ${input.text.length}).`, {
          minChars: step.minChars,
          length: input.text.length,
        });
      }
      const now = clock.now();
      await this.learning.markStepDone(ctx, e, step, now, { reflection_text: input.text });
      // The audit entry has the length, never the text.
      await ctx.audit({
        action: 'guided.reflection_submit',
        resourceType: 'enrollment',
        resourceId: e.id,
        details: { stepKey: key, stepTitle: step.title, length: input.text.length, courseId: e.course.id },
      });
      return this.result(ctx, e, now, true);
    });
  }

  // ---- helpers ----

  private find(e: EnrollmentRow, key: string): { step: FrozenGuidedStep; index: number } {
    const steps = e.version.steps;
    if (!steps) throw AppError.notFound('Step');
    const index = steps.findIndex((s) => s.key === key);
    if (index < 0) throw AppError.notFound('Step');
    return { step: steps[index]!, index };
  }

  private async openStep(ctx: UowContext, actor: Actor, id: string, key: string) {
    const e = await this.learning.enrollment(actor, id, ctx.tx, true);
    const { step, index } = this.find(e, key);
    const rows = await this.learning.stepRows(e.id, ctx.tx, true);
    this.learning.assertOpen(e, rows, index);
    return { e, step, row: rows.find((r) => r.stepKey === key) as StepRow | undefined };
  }

  private async result(ctx: UowContext, e: EnrollmentRow, now: Date, stepDone: boolean): Promise<StepResult> {
    const settled = await this.learning.settle(ctx, e, now);
    return { stepDone, status: settled.status, progressPct: settled.progressPct, completed: settled.completed };
  }

  /** The step's questions without the answer key, options shuffled afresh each time (true or false stays in order). */
  private learnerQuestions(step: FrozenCheckpointStep): LearnerQuestion[] {
    const rand = mulberry32(seedNumber(randomBytes(4).toString('hex')));
    return step.questions.map((q) => ({
      key: q.key,
      type: q.type,
      prompt: q.prompt,
      options: (q.type === 'TRUE_FALSE' ? q.options : shuffled(q.options, rand)).map((o) => ({ id: o.id, text: o.text })),
      points: q.points,
    }));
  }

  private async lastTry(db: Kysely<Database>, enrollmentId: string, key: string): Promise<LearnerCheckpointTry | null> {
    const r = await db
      .selectFrom('guided_checkpoint_tries')
      .select(['score', 'passed', 'wrong_keys', 'submitted_at'])
      .where('enrollment_id', '=', enrollmentId)
      .where('step_key', '=', key)
      .orderBy('submitted_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    if (!r) return null;
    return { score: Number(r.score), passed: !!r.passed, wrongKeys: (r.wrong_keys ?? []) as string[], at: new Date(r.submitted_at).toISOString() };
  }
}
