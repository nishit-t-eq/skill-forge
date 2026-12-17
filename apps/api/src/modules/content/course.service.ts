import { Inject, Injectable } from '@nestjs/common';
import {
  assetKindFromMime,
  AUTHORABLE_MODULE_TYPES,
  type ContentItem,
  type CourseConfig,
  type CourseDetail,
  type CourseDraft,
  type CourseListItem,
  type CourseVersionDetail,
  type CourseVersionItem,
  type ChangeSummaryEntry,
  type CreateCourseInput,
  type PublishProblem,
  type TestConfig,
  type UpdateCourseDetailsInput,
  type UpdateDraftInput,
} from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { Database } from '../../db/types';
import type { Kysely } from 'kysely';
import { diffSnapshots, snapshotHash, type CourseSnapshot } from './course-snapshot';
import { hasTest, loadBank, publishSnapshot, type BankQuestion } from './test-freeze';

type AssetSummary = CourseDetail['assets'][number];

interface DraftRow {
  module_type: CourseSnapshot['moduleType'];
  config: Record<string, unknown>;
  estimated_hours: number | null;
  passing_score: number | null;
  max_attempts: number | null;
  time_limit_minutes: number | null;
  is_proctored: number;
}

const toSnapshot = (r: DraftRow): CourseSnapshot => ({
  moduleType: r.module_type,
  estimatedHours: r.estimated_hours == null ? null : Number(r.estimated_hours),
  passingScore: r.passing_score == null ? null : Number(r.passing_score),
  maxAttempts: r.max_attempts,
  timeLimitMinutes: r.time_limit_minutes,
  isProctored: !!r.is_proctored,
  config: r.config,
});

const itemsOf = (config: Record<string, unknown>): ContentItem[] =>
  Array.isArray(config.contentItems) ? (config.contentItems as ContentItem[]) : [];

/** The test settings of a stored config, without any frozen questions (those hold the answer key). */
export const testSettingsOf = (config: Record<string, unknown>): TestConfig | null => {
  const t = config.test as TestConfig | null | undefined;
  if (!t) return null;
  return {
    selection: t.selection,
    shuffle: t.shuffle,
    revealRule: t.revealRule,
    hintsAllowed: t.hintsAllowed,
  };
};

const isoOrNull = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

/** Courses, their single draft and their published versions (spec 4.5, ADR-012). */
@Injectable()
export class CourseService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
  ) {}

  async list(actor: Actor): Promise<CourseListItem[]> {
    const rows = await this.db
      .selectFrom('courses as c')
      .innerJoin('course_drafts as d', 'd.course_id', 'c.id')
      .leftJoin('course_versions as v', 'v.id', 'c.current_version_id')
      .select([
        'c.id',
        'c.title',
        'c.category',
        'd.module_type',
        'd.config',
        'd.estimated_hours',
        'd.passing_score',
        'd.max_attempts',
        'd.time_limit_minutes',
        'd.is_proctored',
        'd.updated_at',
        'v.version_number',
        'v.published_at',
        'v.content_hash',
      ])
      .where('c.tenant_id', '=', actor.tenantId)
      .where('c.deleted_at', 'is', null)
      .orderBy('c.title')
      .execute();
    const bank = rows.some((r) => hasTest(r.config)) ? await loadBank(this.db, actor.tenantId) : [];
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      category: r.category,
      moduleType: r.module_type,
      estimatedHours: r.estimated_hours == null ? null : Number(r.estimated_hours),
      currentVersion: r.version_number,
      publishedAt: isoOrNull(r.published_at),
      hasUnpublishedChanges:
        r.content_hash !== snapshotHash(publishSnapshot(toSnapshot(r), bank).snapshot),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
  }

  async get(actor: Actor, id: string): Promise<CourseDetail> {
    const course = await this.db
      .selectFrom('courses as c')
      .innerJoin('course_drafts as d', 'd.course_id', 'c.id')
      .innerJoin('users as u', 'u.id', 'd.updated_by')
      .select([
        'c.id',
        'c.title',
        'c.category',
        'c.description',
        'c.skill_tags',
        'c.current_version_id',
        'd.module_type',
        'd.config',
        'd.estimated_hours',
        'd.passing_score',
        'd.max_attempts',
        'd.time_limit_minutes',
        'd.is_proctored',
        'd.updated_at',
        'u.id as updated_by_id',
        'u.full_name as updated_by_name',
      ])
      .where('c.id', '=', id)
      .where('c.tenant_id', '=', actor.tenantId)
      .where('c.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!course) throw AppError.notFound('Course');

    const snapshot = toSnapshot(course);
    const draft: CourseDraft = {
      moduleType: snapshot.moduleType,
      config: {
        contentItems: itemsOf(snapshot.config),
        test: testSettingsOf(snapshot.config),
      } satisfies CourseConfig,
      estimatedHours: snapshot.estimatedHours,
      passingScore: snapshot.passingScore,
      maxAttempts: snapshot.maxAttempts,
      timeLimitMinutes: snapshot.timeLimitMinutes,
      isProctored: snapshot.isProctored,
      updatedAt: new Date(course.updated_at).toISOString(),
      updatedBy: { id: course.updated_by_id, fullName: course.updated_by_name },
    };
    const current = course.current_version_id
      ? await this.versionRow(course.id, { id: course.current_version_id })
      : null;
    const [assets, active, bank] = await Promise.all([
      this.assetSummaries(
        actor.tenantId,
        itemsOf(snapshot.config).map((i) => i.assetId),
      ),
      this.activeAssignmentCount(course.id),
      hasTest(snapshot.config)
        ? loadBank(this.db, actor.tenantId)
        : Promise.resolve([] as BankQuestion[]),
    ]);
    return {
      id: course.id,
      title: course.title,
      category: course.category,
      description: course.description,
      skillTags: course.skill_tags ?? [],
      draft,
      assets,
      currentVersion: current ? this.toVersionItem(current) : null,
      hasUnpublishedChanges:
        current?.content_hash !== snapshotHash(publishSnapshot(snapshot, bank).snapshot),
      activeAssignments: active,
    };
  }

  async create(actor: Actor, meta: RequestMeta, input: CreateCourseInput): Promise<CourseDetail> {
    const id = newId();
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .insertInto('courses')
        .values({
          id,
          tenant_id: actor.tenantId,
          title: input.title,
          category: input.category ?? null,
          created_by: actor.userId,
        })
        .execute();
      await ctx.tx
        .insertInto('course_drafts')
        .values({
          course_id: id,
          tenant_id: actor.tenantId,
          module_type: input.moduleType,
          config: JSON.stringify({ contentItems: [] }),
          estimated_hours: null,
          passing_score: null,
          // Practice Tests default to unlimited attempts; quizzes to three (spec 5.4).
          max_attempts: input.moduleType === 'PRACTICE_TEST' ? null : 3,
          time_limit_minutes: null,
          is_proctored: false,
          updated_by: actor.userId,
        })
        .execute();
      await ctx.audit({
        action: 'course.create',
        resourceType: 'course',
        resourceId: id,
        details: {
          title: input.title,
          moduleType: input.moduleType,
          category: input.category ?? null,
        },
      });
    });
    return this.get(actor, id);
  }

  async updateDetails(
    actor: Actor,
    meta: RequestMeta,
    id: string,
    input: UpdateCourseDetailsInput,
  ): Promise<CourseDetail> {
    const before = await this.get(actor, id);
    const changes: Record<string, { before: unknown; after: unknown }> = {};
    const compare = (field: string, a: unknown, b: unknown) => {
      if (JSON.stringify(a) !== JSON.stringify(b)) changes[field] = { before: a, after: b };
    };
    compare('title', before.title, input.title);
    compare('category', before.category, input.category);
    compare('description', before.description, input.description);
    compare('skillTags', before.skillTags, input.skillTags);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .updateTable('courses')
        .set({
          title: input.title,
          category: input.category,
          description: input.description,
          skill_tags: JSON.stringify(input.skillTags),
        })
        .where('id', '=', id)
        .execute();
      await ctx.audit({
        action: 'course.update',
        resourceType: 'course',
        resourceId: id,
        details: { changes },
      });
    });
    return this.get(actor, id);
  }

  async saveDraft(
    actor: Actor,
    meta: RequestMeta,
    id: string,
    input: UpdateDraftInput,
  ): Promise<CourseDetail> {
    const ids = input.config.contentItems.map((i) => i.assetId);
    if (new Set(ids).size !== ids.length)
      throw AppError.unprocessable(
        'DUPLICATE_FILE',
        'Each file can be added to a course only once.',
      );
    const known = await this.assetSummaries(actor.tenantId, ids);
    const missing = ids.filter((a) => !known.some((k) => k.id === a));
    if (missing.length > 0) {
      throw AppError.unprocessable(
        'UNKNOWN_FILE',
        'Some files are no longer in the library. Remove them and try again.',
        { assetIds: missing },
      );
    }
    const selection = input.config.test?.selection;
    if (selection?.mode === 'FIXED' && selection.questionIds.length > 0) {
      // Deleted questions are allowed here, so a draft that already uses one can still be saved;
      // publishing is what refuses them.
      const found = await this.db
        .selectFrom('question_bank_items')
        .select('id')
        .where('tenant_id', '=', actor.tenantId)
        .where('id', 'in', selection.questionIds)
        .execute();
      const unknown = selection.questionIds.filter((q) => !found.some((f) => f.id === q));
      if (unknown.length > 0) {
        throw AppError.unprocessable(
          'UNKNOWN_QUESTION',
          'Some questions are not in the question bank. Remove them and try again.',
          { questionIds: unknown },
        );
      }
    }
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const prev = await this.lockDraft(ctx.tx, actor.tenantId, id);
      const next: DraftRow = {
        module_type: prev.module_type,
        config: input.config,
        estimated_hours: input.estimatedHours,
        passing_score: input.passingScore,
        max_attempts: input.maxAttempts,
        time_limit_minutes: input.timeLimitMinutes,
        is_proctored: input.isProctored ? 1 : 0,
      };
      await ctx.tx
        .updateTable('course_drafts')
        .set({
          config: JSON.stringify(input.config),
          estimated_hours: input.estimatedHours,
          passing_score: input.passingScore,
          max_attempts: input.maxAttempts,
          time_limit_minutes: input.timeLimitMinutes,
          is_proctored: input.isProctored,
          updated_by: actor.userId,
        })
        .where('course_id', '=', id)
        .execute();
      const names = new Map(known.map((k) => [k.id, k.name]));
      const prevNames = await this.assetSummaries(
        actor.tenantId,
        itemsOf(prev.config).map((i) => i.assetId),
      );
      for (const p of prevNames) names.set(p.id, p.name);
      await ctx.audit({
        action: 'course.draft_save',
        resourceType: 'course',
        resourceId: id,
        details: { changes: diffSnapshots(toSnapshot(prev), toSnapshot(next), names) },
      });
    });
    return this.get(actor, id);
  }

  async discardDraft(actor: Actor, meta: RequestMeta, id: string): Promise<CourseDetail> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await this.lockDraft(ctx.tx, actor.tenantId, id);
      const course = await ctx.tx
        .selectFrom('courses')
        .select('current_version_id')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      if (!course.current_version_id) {
        throw AppError.conflict(
          'NOT_PUBLISHED',
          'This course has no published version to go back to.',
        );
      }
      const v = await ctx.tx
        .selectFrom('course_versions')
        .selectAll()
        .where('id', '=', course.current_version_id)
        .executeTakeFirstOrThrow();
      await ctx.tx
        .updateTable('course_drafts')
        .set({
          module_type: v.module_type,
          config: JSON.stringify({ ...v.config, test: testSettingsOf(v.config) }),
          estimated_hours: v.estimated_hours,
          passing_score: v.passing_score,
          max_attempts: v.max_attempts,
          time_limit_minutes: v.time_limit_minutes,
          is_proctored: v.is_proctored,
          updated_by: actor.userId,
        })
        .where('course_id', '=', id)
        .execute();
      await ctx.audit({
        action: 'course.draft_discard',
        resourceType: 'course',
        resourceId: id,
        details: { backToVersion: v.version_number },
      });
    });
    return this.get(actor, id);
  }

  /** Checks a draft against the publish rules (spec 4.5). An empty list means it can be published. */
  async publishProblems(
    actor: Actor,
    draft: CourseSnapshot,
    testProblems: PublishProblem[],
  ): Promise<PublishProblem[]> {
    const problems: PublishProblem[] = [];
    if (!(AUTHORABLE_MODULE_TYPES as readonly string[]).includes(draft.moduleType)) {
      problems.push({
        field: 'moduleType',
        message: 'Courses of this type cannot be published from Content Studio yet.',
      });
    }
    const test = draft.config.test;
    if (draft.moduleType === 'PRACTICE_TEST' && !test)
      problems.push({ field: 'test', message: 'Add questions to the practice test.' });
    if (draft.moduleType === 'ASSET_QUIZ' && test && draft.passingScore == null) {
      problems.push({ field: 'passingScore', message: 'Enter the pass mark (0 to 100).' });
    }
    problems.push(...testProblems);
    if (draft.estimatedHours == null)
      problems.push({
        field: 'estimatedHours',
        message: 'Enter the estimated hours (0.5 to 200).',
      });
    const items = itemsOf(draft.config);
    if (draft.moduleType === 'ASSET_QUIZ' && items.length === 0) {
      problems.push({ field: 'content', message: 'Add at least one file to the course.' });
    }
    const known = await this.assetSummaries(
      actor.tenantId,
      items.map((i) => i.assetId),
    );
    const missing = items.length - known.length;
    if (missing > 0) {
      problems.push({
        field: 'content',
        message: `${missing} file${missing === 1 ? ' was' : 's were'} deleted from the library. Remove ${missing === 1 ? 'it' : 'them'} from the course.`,
      });
    }
    if (draft.isProctored) {
      problems.push({
        field: 'isProctored',
        message:
          'Proctored courses can be published once the Exam Runner is ready. Turn off Proctored to publish.',
      });
    }
    return problems;
  }

  async publish(actor: Actor, meta: RequestMeta, id: string): Promise<CourseDetail> {
    if (!actor.permissions.includes('content:manage')) throw AppError.forbidden();
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const draftRow = await this.lockDraft(ctx.tx, actor.tenantId, id);
      const bank = hasTest(draftRow.config) ? await loadBank(ctx.tx, actor.tenantId) : [];
      const frozen = publishSnapshot(toSnapshot(draftRow), bank);
      const draft = frozen.snapshot;
      const problems = await this.publishProblems(actor, draft, frozen.problems);
      if (problems.length > 0) {
        throw AppError.unprocessable('PUBLISH_BLOCKED', 'This course cannot be published yet.', {
          problems,
        });
      }
      const course = await ctx.tx
        .selectFrom('courses')
        .select('current_version_id')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const prev = course.current_version_id
        ? await ctx.tx
            .selectFrom('course_versions')
            .selectAll()
            .where('id', '=', course.current_version_id)
            .executeTakeFirstOrThrow()
        : null;
      const hash = snapshotHash(draft);
      if (prev?.content_hash === hash)
        throw AppError.conflict(
          'NOTHING_TO_PUBLISH',
          'There are no changes since the last published version.',
        );

      const items = itemsOf(draft.config);
      const prevItems = prev ? itemsOf(prev.config) : [];
      const names = new Map(
        (
          await this.assetSummaries(
            actor.tenantId,
            [...items, ...prevItems].map((i) => i.assetId),
            true,
          )
        ).map((a) => [a.id, a.name]),
      );
      const changeSummary: ChangeSummaryEntry[] = diffSnapshots(
        prev ? toSnapshot(prev) : null,
        draft,
        names,
      );
      const last = await ctx.tx
        .selectFrom('course_versions')
        .select((eb) => eb.fn.max('version_number').as('n'))
        .where('course_id', '=', id)
        .executeTakeFirst();
      const versionNumber = Number(last?.n ?? 0) + 1;
      const versionId = newId();
      await ctx.tx
        .insertInto('course_versions')
        .values({
          id: versionId,
          course_id: id,
          version_number: versionNumber,
          module_type: draft.moduleType,
          estimated_hours: draft.estimatedHours!,
          config: JSON.stringify(draft.config),
          passing_score: draft.passingScore,
          time_limit_minutes: draft.timeLimitMinutes,
          max_attempts: draft.maxAttempts,
          is_proctored: draft.isProctored,
          integrity_policy_id: null,
          content_hash: hash,
          change_summary: JSON.stringify(changeSummary),
          published_at: new Date(),
          published_by: actor.userId,
          created_by: actor.userId,
        })
        .execute();
      if (items.length > 0) {
        await ctx.tx
          .insertInto('course_version_assets')
          .values(items.map((i) => ({ course_version_id: versionId, asset_id: i.assetId })))
          .execute();
      }
      await ctx.tx
        .updateTable('courses')
        .set({ current_version_id: versionId })
        .where('id', '=', id)
        .execute();
      await ctx.audit({
        action: 'course.publish',
        resourceType: 'course',
        resourceId: id,
        details: { versionNumber, versionId, contentHash: hash, changeSummary },
      });
      await ctx.emit({
        aggregateType: 'course',
        aggregateId: id,
        eventType: 'course.published',
        payload: { courseId: id, versionId, versionNumber },
      });
    });
    return this.get(actor, id);
  }

  async versions(actor: Actor, id: string): Promise<CourseVersionItem[]> {
    await this.ensureCourse(actor, id);
    const rows = await this.versionQuery(id).orderBy('v.version_number', 'desc').execute();
    return rows.map((r) => this.toVersionItem(r));
  }

  async version(actor: Actor, id: string, versionNumber: number): Promise<CourseVersionDetail> {
    await this.ensureCourse(actor, id);
    const row = await this.versionRow(id, { number: versionNumber });
    if (!row) throw AppError.notFound('Version');
    const snapshot = toSnapshot(row);
    const items = itemsOf(snapshot.config);
    return {
      ...this.toVersionItem(row),
      passingScore: snapshot.passingScore,
      maxAttempts: snapshot.maxAttempts,
      timeLimitMinutes: snapshot.timeLimitMinutes,
      isProctored: snapshot.isProctored,
      config: { contentItems: items, test: testSettingsOf(snapshot.config) },
      assets: await this.assetSummaries(
        actor.tenantId,
        items.map((i) => i.assetId),
        true,
      ),
    };
  }

  async remove(actor: Actor, meta: RequestMeta, id: string): Promise<void> {
    const course = await this.get(actor, id);
    if (course.activeAssignments > 0) {
      throw AppError.conflict(
        'COURSE_IN_USE',
        `“${course.title}” is part of ${course.activeAssignments} active assignment${course.activeAssignments === 1 ? '' : 's'} and cannot be deleted.`,
      );
    }
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const bundles = await ctx.tx
        .selectFrom('bundle_items as bi')
        .innerJoin('bundles as b', 'b.id', 'bi.bundle_id')
        .select(['b.id', 'b.title'])
        .where('bi.course_id', '=', id)
        .execute();
      await ctx.tx.deleteFrom('bundle_items').where('course_id', '=', id).execute();
      await ctx.tx
        .updateTable('courses')
        .set({ deleted_at: new Date() })
        .where('id', '=', id)
        .execute();
      await ctx.audit({
        action: 'course.delete',
        resourceType: 'course',
        resourceId: id,
        details: { title: course.title, removedFromBundles: bundles.map((b) => b.title) },
      });
    });
  }

  // ---- helpers ----

  private async ensureCourse(actor: Actor, id: string) {
    const row = await this.db
      .selectFrom('courses')
      .select('id')
      .where('id', '=', id)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!row) throw AppError.notFound('Course');
  }

  private async lockDraft(tx: Kysely<Database>, tenantId: string, id: string): Promise<DraftRow> {
    const row = await tx
      .selectFrom('course_drafts as d')
      .innerJoin('courses as c', 'c.id', 'd.course_id')
      .select([
        'd.module_type',
        'd.config',
        'd.estimated_hours',
        'd.passing_score',
        'd.max_attempts',
        'd.time_limit_minutes',
        'd.is_proctored',
      ])
      .where('d.course_id', '=', id)
      .where('c.tenant_id', '=', tenantId)
      .where('c.deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw AppError.notFound('Course');
    return row;
  }

  private versionQuery(courseId: string) {
    return this.db
      .selectFrom('course_versions as v')
      .leftJoin('users as u', 'u.id', 'v.published_by')
      .select([
        'v.id',
        'v.version_number',
        'v.module_type',
        'v.config',
        'v.estimated_hours',
        'v.passing_score',
        'v.max_attempts',
        'v.time_limit_minutes',
        'v.is_proctored',
        'v.content_hash',
        'v.change_summary',
        'v.published_at',
        'u.id as published_by_id',
        'u.full_name as published_by_name',
      ])
      .where('v.course_id', '=', courseId);
  }

  private versionRow(courseId: string, by: { id: string } | { number: number }) {
    const q = this.versionQuery(courseId);
    return (
      'id' in by ? q.where('v.id', '=', by.id) : q.where('v.version_number', '=', by.number)
    ).executeTakeFirst();
  }

  private toVersionItem(
    r: NonNullable<Awaited<ReturnType<CourseService['versionRow']>>>,
  ): CourseVersionItem {
    return {
      id: r.id,
      versionNumber: r.version_number,
      moduleType: r.module_type,
      estimatedHours: Number(r.estimated_hours),
      publishedAt: isoOrNull(r.published_at),
      publishedBy: r.published_by_id
        ? { id: r.published_by_id, fullName: r.published_by_name ?? '' }
        : null,
      contentHash: r.content_hash,
      changeSummary: (r.change_summary ?? []) as unknown as ChangeSummaryEntry[],
    };
  }

  /** Library files by id, in the order asked. Deleted files are left out unless `includeDeleted`. */
  private async assetSummaries(
    tenantId: string,
    ids: string[],
    includeDeleted = false,
  ): Promise<AssetSummary[]> {
    if (ids.length === 0) return [];
    let q = this.db
      .selectFrom('content_assets')
      .select(['id', 'original_filename', 'mime_type', 'page_count', 'duration_seconds'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', ids);
    if (!includeDeleted) q = q.where('deleted_at', 'is', null);
    const rows = new Map((await q.execute()).map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const r = rows.get(id);
      return r
        ? [
            {
              id: r.id,
              name: r.original_filename,
              kind: assetKindFromMime(r.mime_type) ?? 'PDF',
              pageCount: r.page_count,
              durationSeconds: r.duration_seconds,
            },
          ]
        : [];
    });
  }

  private async activeAssignmentCount(courseId: string): Promise<number> {
    const row = await this.db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .select((eb) => eb.fn.count<number>('a.id').distinct().as('n'))
      .where('e.course_id', '=', courseId)
      .where('a.status', '=', 'ACTIVE')
      .where('a.deleted_at', 'is', null)
      .executeTakeFirst();
    return Number(row?.n ?? 0);
  }
}
