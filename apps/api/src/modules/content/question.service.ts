import { Inject, Injectable } from '@nestjs/common';
import { QUESTION_TYPES, type QuestionItem, type QuestionListQuery, type QuestionType, type SaveQuestionInput, type TestConfig, type WrittenConfig } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import { clock } from '../../common/clock';

type Row = {
  id: string;
  question_type: string;
  prompt: string;
  options: { id: string; text: string; isCorrect: boolean }[] | null;
  explanation: string | null;
  hint: string | null;
  points: number;
  difficulty: 'EASY' | 'MEDIUM' | 'HARD';
  tags: string[] | null;
  rubric: unknown;
  created_by: string | null;
  creator_name: string | null;
  created_at: Date;
  updated_at: Date;
};

/** Courses that use a question: drafts with it in a fixed list, and current versions that froze it. */
type Usage = Map<string, { courseId: string; title: string }[]>;

/**
 * The live question bank (spec 5.1). Editing changes only drafts; published versions keep their
 * frozen copy. Deleting hides the question (soft delete).
 */
@Injectable()
export class QuestionService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
  ) {}

  private base(tenantId: string) {
    return this.db
      .selectFrom('question_bank_items as q')
      .leftJoin('users as u', 'u.id', 'q.created_by')
      .select([
        'q.id',
        'q.question_type',
        'q.prompt',
        'q.options',
        'q.explanation',
        'q.hint',
        'q.points',
        'q.difficulty',
        'q.tags',
        'q.rubric',
        'q.created_by',
        'u.full_name as creator_name',
        'q.created_at',
        'q.updated_at',
      ])
      .where('q.tenant_id', '=', tenantId)
      .where('q.deleted_at', 'is', null)
      .where('q.question_type', 'in', [...QUESTION_TYPES]);
  }

  async list(actor: Actor, query: QuestionListQuery): Promise<QuestionItem[]> {
    let qb = this.base(actor.tenantId).orderBy('q.created_at', 'desc').limit(1000);
    if (query.q) qb = qb.where('q.prompt', 'like', `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    if (query.type) qb = qb.where('q.question_type', '=', query.type);
    if (query.difficulty) qb = qb.where('q.difficulty', '=', query.difficulty);
    let rows = (await qb.execute()) as Row[];
    if (query.tag) {
      const wanted = query.tag.toLowerCase();
      rows = rows.filter((r) => (r.tags ?? []).some((t) => t.toLowerCase() === wanted));
    }
    const usage = await this.usage(actor.tenantId);
    return rows.map((r) => this.toItem(r, usage));
  }

  async get(actor: Actor, id: string): Promise<QuestionItem> {
    const row = (await this.base(actor.tenantId).where('q.id', '=', id).executeTakeFirst()) as Row | undefined;
    if (!row) throw AppError.notFound('Question');
    return this.toItem(row, await this.usage(actor.tenantId));
  }

  async create(actor: Actor, meta: RequestMeta, input: SaveQuestionInput): Promise<QuestionItem> {
    const id = newId();
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .insertInto('question_bank_items')
        .values({ id, tenant_id: actor.tenantId, ...this.columns(input), created_by: actor.userId, updated_by: actor.userId })
        .execute();
      await ctx.audit({ action: 'question.create', resourceType: 'question', resourceId: id, details: { after: input } });
    });
    return this.get(actor, id);
  }

  async update(actor: Actor, meta: RequestMeta, id: string, input: SaveQuestionInput): Promise<QuestionItem> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const before = await ctx.tx
        .selectFrom('question_bank_items')
        .select(['question_type', 'prompt', 'options', 'explanation', 'hint', 'points', 'difficulty', 'tags', 'rubric'])
        .where('id', '=', id)
        .where('tenant_id', '=', actor.tenantId)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!before) throw AppError.notFound('Question');
      await ctx.tx
        .updateTable('question_bank_items')
        .set({ ...this.columns(input), updated_by: actor.userId })
        .where('id', '=', id)
        .execute();
      await ctx.audit({
        action: 'question.update',
        resourceType: 'question',
        resourceId: id,
        details: { before: this.inputOf(before), after: input },
      });
    });
    return this.get(actor, id);
  }

  /** Hides the question. Drafts that use it show a warning and cannot be published until it is replaced. */
  async remove(actor: Actor, meta: RequestMeta, id: string): Promise<void> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const row = await ctx.tx
        .selectFrom('question_bank_items')
        .select(['prompt'])
        .where('id', '=', id)
        .where('tenant_id', '=', actor.tenantId)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw AppError.notFound('Question');
      await ctx.tx.updateTable('question_bank_items').set({ deleted_at: clock.now(), updated_by: actor.userId }).where('id', '=', id).execute();
      const drafts = (await this.usage(actor.tenantId, ctx.tx)).get(id) ?? [];
      await ctx.audit({
        action: 'question.delete',
        resourceType: 'question',
        resourceId: id,
        details: { prompt: row.prompt.slice(0, 200), usedBy: drafts.map((d) => d.title) },
      });
    });
  }

  private columns(input: SaveQuestionInput) {
    return {
      question_type: input.type,
      prompt: input.prompt,
      options: JSON.stringify(input.options),
      explanation: input.explanation,
      hint: input.hint,
      points: input.points,
      difficulty: input.difficulty,
      tags: JSON.stringify(input.tags),
      // A written answer keeps its model answer, box size, minimum words and rubric here (ADR-025).
      rubric: input.type === 'WRITTEN' && input.written ? JSON.stringify(input.written) : null,
    };
  }

  private inputOf(r: Pick<Row, 'prompt' | 'options' | 'explanation' | 'hint' | 'points' | 'difficulty' | 'tags' | 'rubric'> & { question_type: string }): SaveQuestionInput {
    const written = r.question_type === 'WRITTEN' && r.rubric ? (r.rubric as WrittenConfig) : null;
    return {
      type: r.question_type as QuestionType,
      prompt: r.prompt,
      options: r.options ?? [],
      explanation: r.explanation,
      hint: r.hint,
      points: Number(r.points),
      difficulty: r.difficulty,
      tags: r.tags ?? [],
      ...(written ? { written } : {}),
    };
  }

  private toItem(r: Row, usage: Usage): QuestionItem {
    return {
      id: r.id,
      ...this.inputOf(r),
      usedBy: usage.get(r.id) ?? [],
      createdBy: r.created_by ? { id: r.created_by, fullName: r.creator_name ?? 'Unknown' } : null,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  /** Which courses use each question, from fixed lists in drafts and questions frozen in current versions. */
  async usage(tenantId: string, db: DB = this.db): Promise<Usage> {
    const courses = await db
      .selectFrom('courses as c')
      .leftJoin('course_drafts as d', 'd.course_id', 'c.id')
      .leftJoin('course_versions as v', 'v.id', 'c.current_version_id')
      .select(['c.id', 'c.title', 'd.config as draft_config', 'v.config as version_config'])
      .where('c.tenant_id', '=', tenantId)
      .where('c.deleted_at', 'is', null)
      .execute();
    const usage: Usage = new Map();
    for (const c of courses) {
      const ids = new Set<string>();
      const draftTest = (c.draft_config as { test?: TestConfig | null } | null)?.test;
      if (draftTest?.selection.mode === 'FIXED') draftTest.selection.questionIds.forEach((id) => ids.add(id));
      const frozen = (c.version_config as { test?: { questions?: { key: string }[] } | null } | null)?.test?.questions ?? [];
      frozen.forEach((q) => ids.add(q.key));
      for (const id of ids) {
        const list = usage.get(id) ?? [];
        list.push({ courseId: c.id, title: c.title });
        usage.set(id, list);
      }
    }
    return usage;
  }
}
