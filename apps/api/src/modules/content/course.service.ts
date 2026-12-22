import { Inject, Injectable } from '@nestjs/common';
import {
  assetKindFromMime,
  AUTHORABLE_MODULE_TYPES,
  canIssueCertificate,
  defaultCertificateFor,
  type CertificateConfig,
  emptyDeck,
  emptyHomework,
  isScormType,
  type ScormPackageRef,
  FLASHCARD_IMAGE_KINDS,
  WRITTEN_DEFAULT_PASS_MARK,
  type HomeworkConfig,
  GUIDED_FILE_KINDS,
  type AssetKind,
  type FlashcardDeck,
  type GuidedConfig,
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
  type DeletedCourseItem,
} from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { Database } from '../../db/types';
import type { Kysely } from 'kysely';
import { diffSnapshots, snapshotHash, type CourseSnapshot } from './course-snapshot';
import { loadBank, needsBank, publishSnapshot, type BankQuestion } from './test-freeze';
import { clock } from '../../common/clock';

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

const deckOf = (config: Record<string, unknown>) => (config.flashcards ?? null) as FlashcardDeck | null;

/** Guided Learning steps without any frozen checkpoint questions (those hold the answer key). */
export const guidedSettingsOf = (config: Record<string, unknown>): GuidedConfig | null => {
  const g = config.guided as GuidedConfig | null | undefined;
  if (!g) return null;
  return {
    steps: g.steps.map((step) => {
      if (step.type !== 'CHECKPOINT') return step;
      const { key, type, title, questionIds, passPct } = step;
      return { key, type, title, questionIds, passPct };
    }),
  };
};

/** Homework settings of a stored config (ADR-025). */
const homeworkOf = (config: Record<string, unknown>) => (config.homework ?? null) as HomeworkConfig | null;

/** The certificate setting of a stored config; off (null) when missing or switched off (ADR-018). */
export const certificateOf = (config: Record<string, unknown>): CertificateConfig | null => {
  const c = config.certificate as CertificateConfig | null | undefined;
  return c?.enabled ? { enabled: true, validMonths: c.validMonths ?? null } : null;
};

/** The SCORM package of a stored config (ADR-026), or null. */
export const scormOf = (config: Record<string, unknown>): ScormPackageRef | null => {
  const s = config.scorm as ScormPackageRef | null | undefined;
  return s && typeof s.packageId === 'string' ? s : null;
};

/** A stored config as the editor sees it: no frozen questions anywhere. */
export const editableConfigOf = (config: Record<string, unknown>): CourseConfig => ({
  contentItems: itemsOf(config),
  // A published Homework also holds the test it freezes into; the editor works on the homework part.
  test: homeworkOf(config) ? null : testSettingsOf(config),
  homework: homeworkOf(config),
  flashcards: deckOf(config),
  guided: guidedSettingsOf(config),
  certificate: certificateOf(config),
  scorm: scormOf(config),
});

/** Every stored file a config depends on, the SCORM package ZIP included (purge and restore checks). */
export const storedFileIdsOf = (config: Record<string, unknown>): string[] => {
  const pkg = scormOf(config);
  return pkg ? [...assetIdsOf(config), pkg.assetId] : assetIdsOf(config);
};

/** Every library file a config uses: course files, card images and step files, without repeats. */
export const assetIdsOf = (config: Record<string, unknown>): string[] => {
  const ids = itemsOf(config).map((i) => i.assetId);
  for (const c of deckOf(config)?.cards ?? []) if (c.imageAssetId) ids.push(c.imageAssetId);
  for (const st of (config.guided as GuidedConfig | null | undefined)?.steps ?? [])
    if (st.type === 'READING' && st.assetId) ids.push(st.assetId);
  ids.push(...(homeworkOf(config)?.starterAssetIds ?? []));
  return [...new Set(ids)];
};

/**
 * Keeps only the parts of a config that the module type uses (ADR-017). Flashcards and Guided Learning
 * have no test; Guided Learning keeps its files in Reading steps, not in the Content tab.
 */
const configForType = (moduleType: string, config: CourseConfig): CourseConfig => ({
  contentItems: moduleType === 'GUIDED_LEARNING' || isScormType(moduleType) ? [] : config.contentItems,
  test:
    moduleType === 'DESCRIPTIVE_EXAM' && config.test
      ? // Written answers are graded by a person: no answers to reveal, no hints.
        { ...config.test, revealRule: 'NEVER', hintsAllowed: false }
      : moduleType === 'ASSET_QUIZ' || moduleType === 'PRACTICE_TEST'
        ? config.test
        : null,
  flashcards: moduleType === 'FLASHCARDS' ? (config.flashcards ?? emptyDeck()) : null,
  guided: moduleType === 'GUIDED_LEARNING' ? (config.guided ?? { steps: [] }) : null,
  homework: moduleType === 'HOMEWORK_HELPER' ? (config.homework ?? emptyHomework()) : null,
  certificate: certificateOf(config),
  // Set by the package upload only; saveDraft puts back the stored value (ADR-026).
  scorm: null,
});

/** Course types without a test: no pass mark, attempts, time limit or proctoring. */
const hasNoTest = (moduleType: string) => moduleType === 'FLASHCARDS' || moduleType === 'GUIDED_LEARNING';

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
    const bank = rows.some((r) => needsBank(r.config)) ? await loadBank(this.db, actor.tenantId) : [];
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
      config: editableConfigOf(snapshot.config),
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
      this.assetSummaries(actor.tenantId, assetIdsOf(snapshot.config)),
      this.activeAssignmentCount(course.id),
      needsBank(snapshot.config)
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
    const written = input.moduleType === 'DESCRIPTIVE_EXAM' || input.moduleType === 'HOMEWORK_HELPER';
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
          // A new Quiz issues a certificate when passed; other types start without one (ADR-018).
          config: JSON.stringify({
            ...(input.moduleType === 'FLASHCARDS'
              ? { contentItems: [], flashcards: emptyDeck() }
              : input.moduleType === 'GUIDED_LEARNING'
                ? { contentItems: [], guided: { steps: [] } }
                : input.moduleType === 'HOMEWORK_HELPER'
                  ? { contentItems: [], homework: emptyHomework() }
                : isScormType(input.moduleType)
                  ? { contentItems: [], scorm: null }
                  : { contentItems: [] }),
            ...(defaultCertificateFor(input.moduleType) ? { certificate: defaultCertificateFor(input.moduleType) } : {}),
          }),
          estimated_hours: null,
          // Written work passes at 70% of the rubric points by default (spec 6.1); SCORM courses pass at 70%
          // when the package reports a score but not passed or failed (ADR-026).
          passing_score: written || isScormType(input.moduleType) ? (written ? WRITTEN_DEFAULT_PASS_MARK : 70) : null,
          // Quizzes and written work default to three attempts (spec 5.4); Practice Tests and SCORM are
          // unlimited; Flashcards and Guided Learning have no test.
          max_attempts: input.moduleType === 'ASSET_QUIZ' || written ? 3 : null,
          // A Descriptive Exam is a timed written exam (spec example: 30 minutes); Homework has no time limit.
          time_limit_minutes: input.moduleType === 'DESCRIPTIVE_EXAM' ? 30 : null,
          // A Descriptive Exam is proctored by default (Q7.12); the author can turn it off.
          is_proctored: input.moduleType === 'DESCRIPTIVE_EXAM',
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
    const draftType = await this.db
      .selectFrom('course_drafts as d')
      .innerJoin('courses as c', 'c.id', 'd.course_id')
      .select('d.module_type')
      .where('d.course_id', '=', id)
      .where('c.tenant_id', '=', actor.tenantId)
      .where('c.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!draftType) throw AppError.notFound('Course');
    if (input.config.certificate?.enabled && !canIssueCertificate(draftType.module_type))
      throw AppError.unprocessable('CERTIFICATE_NOT_ALLOWED', 'A Practice Test is for practice only and cannot issue a certificate.');
    const config = configForType(draftType.module_type, input.config);
    const noTest = hasNoTest(draftType.module_type);
    const isHomework = draftType.module_type === 'HOMEWORK_HELPER';
    // A SCORM package runs at its own pace: a pass mark and attempts, but no time limit or proctoring.
    const scorm = isScormType(draftType.module_type);
    const settings = {
      estimatedHours: input.estimatedHours,
      passingScore: noTest ? null : input.passingScore,
      maxAttempts: noTest ? null : input.maxAttempts,
      // Homework has no time limit (the assignment's due date applies, spec 7.1); nor has a SCORM package.
      timeLimitMinutes: noTest || isHomework || scorm ? null : input.timeLimitMinutes,
      // A Practice Test (ADR-024), Homework (ADR-025) and a SCORM course (ADR-026) are never proctored.
      isProctored: noTest || isHomework || scorm || draftType.module_type === 'PRACTICE_TEST' ? false : input.isProctored,
    };

    const allIds = assetIdsOf(config);
    const known = await this.assetSummaries(actor.tenantId, allIds);
    const missing = allIds.filter((a) => !known.some((k) => k.id === a));
    if (missing.length > 0) {
      throw AppError.unprocessable(
        'UNKNOWN_FILE',
        'Some files are no longer in the library. Remove them and try again.',
        { assetIds: missing },
      );
    }
    const kindOf = new Map(known.map((k) => [k.id, k.kind]));
    const wrongKind = (assetId: string, allowed: readonly AssetKind[]) =>
      !allowed.includes(kindOf.get(assetId) as AssetKind);
    if (config.flashcards?.cards.some((c) => c.imageAssetId && wrongKind(c.imageAssetId, FLASHCARD_IMAGE_KINDS)))
      throw AppError.unprocessable('WRONG_FILE_KIND', 'Card pictures must be PNG, JPEG or WEBP images.');
    if (
      config.guided?.steps.some(
        (st) => st.type === 'READING' && st.assetId && wrongKind(st.assetId, GUIDED_FILE_KINDS),
      )
    )
      throw AppError.unprocessable(
        'WRONG_FILE_KIND',
        'Reading steps can use a video, PDF, Word or Markdown file.',
      );

    const selection = config.test?.selection;
    const questionIds = [
      ...(selection?.mode === 'FIXED' ? selection.questionIds : []),
      ...(config.guided?.steps.flatMap((st) => (st.type === 'CHECKPOINT' ? st.questionIds : [])) ?? []),
    ];
    if (questionIds.length > 0) {
      // Deleted questions are allowed here, so a draft that already uses one can still be saved;
      // publishing is what refuses them.
      const wanted = [...new Set(questionIds)];
      const found = await this.db
        .selectFrom('question_bank_items')
        .select('id')
        .where('tenant_id', '=', actor.tenantId)
        .where('id', 'in', wanted)
        .execute();
      const unknown = wanted.filter((q) => !found.some((f) => f.id === q));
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
      if (scorm) config.scorm = scormOf(prev.config);
      const next: DraftRow = {
        module_type: prev.module_type,
        config,
        estimated_hours: settings.estimatedHours,
        passing_score: settings.passingScore,
        max_attempts: settings.maxAttempts,
        time_limit_minutes: settings.timeLimitMinutes,
        is_proctored: settings.isProctored ? 1 : 0,
      };
      await ctx.tx
        .updateTable('course_drafts')
        .set({
          config: JSON.stringify(config),
          estimated_hours: settings.estimatedHours,
          passing_score: settings.passingScore,
          max_attempts: settings.maxAttempts,
          time_limit_minutes: settings.timeLimitMinutes,
          is_proctored: settings.isProctored,
          updated_by: actor.userId,
        })
        .where('course_id', '=', id)
        .execute();
      const names = new Map(known.map((k) => [k.id, k.name]));
      const prevNames = await this.assetSummaries(actor.tenantId, assetIdsOf(prev.config));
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
          config: JSON.stringify(editableConfigOf(v.config)),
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
    if ((draft.moduleType === 'ASSET_QUIZ' && test) || draft.moduleType === 'DESCRIPTIVE_EXAM' || draft.moduleType === 'HOMEWORK_HELPER') {
      if (draft.passingScore == null) problems.push({ field: 'passingScore', message: 'Enter the pass mark (0 to 100).' });
    }
    if (draft.moduleType === 'DESCRIPTIVE_EXAM' && !test)
      problems.push({ field: 'test', message: 'Add written answer questions to the exam.' });
    if (draft.moduleType === 'HOMEWORK_HELPER') {
      const hw = homeworkOf(draft.config);
      if (!hw?.instructions.trim()) problems.push({ field: 'homework', message: 'Write the instructions for the homework.' });
      if (!hw || hw.written.items.length === 0) problems.push({ field: 'homework', message: 'Add at least one rubric item.' });
    }
    if (draft.moduleType === 'FLASHCARDS') problems.push(...flashcardProblems(deckOf(draft.config)));
    if (isScormType(draft.moduleType)) {
      const pkg = scormOf(draft.config);
      if (!pkg) problems.push({ field: 'scorm', message: 'Upload a SCORM package (.zip file).' });
      else if ((await this.purgedFiles(actor.tenantId, [pkg.assetId])).size > 0)
        problems.push({ field: 'scorm', message: 'The SCORM package was removed from storage. Upload it again.' });
    }
    if (draft.moduleType === 'GUIDED_LEARNING')
      problems.push(...guidedProblems(draft.config.guided as GuidedConfig | null | undefined));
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
    const allIds = assetIdsOf(draft.config);
    const known = await this.assetSummaries(actor.tenantId, allIds);
    const missing = allIds.length - known.length;
    if (missing > 0) {
      problems.push({
        field: 'content',
        message: `${missing} file${missing === 1 ? ' was' : 's were'} deleted from the library. Remove ${missing === 1 ? 'it' : 'them'} from the course${draft.moduleType === 'FLASHCARDS' ? ' or its cards' : draft.moduleType === 'GUIDED_LEARNING' ? "'s steps" : ''}.`,
      });
    }
    // Proctored Quiz courses can be published (ADR-024). A Practice Test is never proctored.
    if (draft.isProctored && draft.moduleType === 'PRACTICE_TEST') {
      problems.push({ field: 'isProctored', message: 'A Practice Test is for practice and cannot be proctored. Turn off Proctored.' });
    } else if (draft.isProctored && draft.moduleType === 'HOMEWORK_HELPER') {
      problems.push({ field: 'isProctored', message: 'Homework is never proctored. Turn off Proctored.' });
    } else if (draft.isProctored && !test) {
      problems.push({ field: 'isProctored', message: 'A proctored course needs a test. Add questions or turn off Proctored.' });
    }
    return problems;
  }

  async publish(actor: Actor, meta: RequestMeta, id: string): Promise<CourseDetail> {
    if (!actor.permissions.includes('content:manage')) throw AppError.forbidden();
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const draftRow = await this.lockDraft(ctx.tx, actor.tenantId, id);
      const bank = needsBank(draftRow.config) ? await loadBank(ctx.tx, actor.tenantId) : [];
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

      // The SCORM ZIP is listed too, so the storage purge never removes a published package.
      const versionAssets = storedFileIdsOf(draft.config);
      const names = new Map(
        (
          await this.assetSummaries(
            actor.tenantId,
            [...new Set([...versionAssets, ...(prev ? assetIdsOf(prev.config) : [])])],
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
          published_at: clock.now(),
          published_by: actor.userId,
          created_by: actor.userId,
        })
        .execute();
      if (versionAssets.length > 0) {
        // Course files, card pictures and step files, so the file access check lets learners open them.
        await ctx.tx
          .insertInto('course_version_assets')
          .values(versionAssets.map((assetId) => ({ course_version_id: versionId, asset_id: assetId })))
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
    return {
      ...this.toVersionItem(row),
      passingScore: snapshot.passingScore,
      maxAttempts: snapshot.maxAttempts,
      timeLimitMinutes: snapshot.timeLimitMinutes,
      isProctored: snapshot.isProctored,
      config: editableConfigOf(snapshot.config),
      assets: await this.assetSummaries(actor.tenantId, assetIdsOf(snapshot.config), true),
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
        .set({ deleted_at: clock.now() })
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

  /** Soft-deleted courses of the company, newest first, for the Archived / Deleted view (spec 11.1). */
  async listDeleted(actor: Actor): Promise<DeletedCourseItem[]> {
    const rows = await this.db
      .selectFrom('courses as c')
      .leftJoin('course_drafts as d', 'd.course_id', 'c.id')
      .select((eb) => [
        'c.id',
        'c.title',
        'c.deleted_at',
        'd.config',
        eb.selectFrom('course_versions as v').select(eb.fn.countAll<number>().as('n')).whereRef('v.course_id', '=', 'c.id').as('versions'),
      ])
      .where('c.tenant_id', '=', actor.tenantId)
      .where('c.deleted_at', 'is not', null)
      .orderBy('c.deleted_at', 'desc')
      .execute();
    const purged = await this.purgedFiles(actor.tenantId, rows.flatMap((r) => (r.config ? storedFileIdsOf(r.config as Record<string, unknown>) : [])));
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      deletedAt: new Date(r.deleted_at!).toISOString(),
      publishedVersions: Number(r.versions ?? 0),
      purgedFiles: (r.config ? storedFileIdsOf(r.config as Record<string, unknown>) : []).flatMap((id) => {
        const name = purged.get(id);
        return name ? [name] : [];
      }),
    }));
  }

  /**
   * Brings a deleted course back (spec 11.1). Refused when its draft uses files the storage purge removed
   * for good; files that are only deleted are left for the publish checks. The course is not put back into
   * the bundles it was taken out of. Audited as course.restore.
   */
  async restore(actor: Actor, meta: RequestMeta, id: string): Promise<CourseDetail> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const course = await ctx.tx
        .selectFrom('courses')
        .select(['id', 'title', 'deleted_at'])
        .where('id', '=', id)
        .where('tenant_id', '=', actor.tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!course) throw AppError.notFound('Course');
      if (!course.deleted_at) throw AppError.conflict('NOT_DELETED', `“${course.title}” is not deleted.`);
      const draft = await ctx.tx.selectFrom('course_drafts').select('config').where('course_id', '=', id).executeTakeFirst();
      const purged = [...(await this.purgedFiles(actor.tenantId, draft ? storedFileIdsOf(draft.config as Record<string, unknown>) : [])).values()];
      if (purged.length > 0) {
        throw AppError.conflict(
          'FILES_PURGED',
          `“${course.title}” cannot be restored: its draft uses ${purged.length === 1 ? 'a file that was' : 'files that were'} removed for good (${purged.join(', ')}).`,
          { files: purged },
        );
      }
      await ctx.tx.updateTable('courses').set({ deleted_at: null }).where('id', '=', id).execute();
      await ctx.audit({
        action: 'course.restore',
        resourceType: 'course',
        resourceId: id,
        details: { title: course.title, deletedAt: new Date(course.deleted_at).toISOString() },
      });
    });
    return this.get(actor, id);
  }

  /** Names of the files, among `ids`, whose content the storage purge removed. */
  private async purgedFiles(tenantId: string, ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .selectFrom('content_assets')
      .select(['id', 'original_filename'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', [...new Set(ids)])
      .where('purged_at', 'is not', null)
      .execute();
    return new Map(rows.map((r) => [r.id, r.original_filename]));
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

/** Flashcards publish rules (spec 4.1). */
function flashcardProblems(deck: FlashcardDeck | null): PublishProblem[] {
  const cards = deck?.cards ?? [];
  if (cards.length === 0) return [{ field: 'flashcards', message: 'Add at least one card.' }];
  const blank = cards.flatMap((c, i) => (!c.front.trim() || !c.back.trim() ? [i + 1] : []));
  if (blank.length === 0) return [];
  return [
    {
      field: 'flashcards',
      message: `Fill in the front and back of card${blank.length === 1 ? '' : 's'} ${blank.slice(0, 10).join(', ')}${blank.length > 10 ? ' and more' : ''}.`,
    },
  ];
}

/** Guided Learning publish rules (spec 5.1). Checkpoint question problems come from freezing. */
function guidedProblems(guided: GuidedConfig | null | undefined): PublishProblem[] {
  const steps = guided?.steps ?? [];
  if (steps.length === 0) return [{ field: 'guided', message: 'Add at least one step.' }];
  const out: PublishProblem[] = [];
  steps.forEach((st, i) => {
    const name = `Step ${i + 1}`;
    if (!st.title.trim()) out.push({ field: 'guided', message: `${name}: enter a title.` });
    if (st.type === 'READING' && !st.bodyMd?.trim() && !st.assetId)
      out.push({ field: 'guided', message: `${name}: write the text or choose a file.` });
    if (st.type === 'REFLECTION' && !st.prompt.trim())
      out.push({ field: 'guided', message: `${name}: write the reflection prompt.` });
  });
  return out;
}
