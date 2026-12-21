import { Inject, Injectable } from '@nestjs/common';
import type { BundleDetail, BundleSummary, DeletedBundleItem, ModuleTypeCode, SaveBundleInput } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import { clock } from '../../common/clock';

/** Bundles: ordered sets of published courses that managers assign (spec 4.7). */
@Injectable()
export class BundleService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
  ) {}

  async list(actor: Actor, onlyId?: string): Promise<BundleSummary[]> {
    let q = this.db
      .selectFrom('bundles as b')
      .leftJoin('bundle_items as bi', 'bi.bundle_id', 'b.id')
      .leftJoin('courses as c', (j) => j.onRef('c.id', '=', 'bi.course_id').on('c.deleted_at', 'is', null))
      .leftJoin('course_versions as v', 'v.id', 'c.current_version_id')
      .select([
        'b.id',
        'b.title',
        'b.description',
        'b.target_stack',
        'bi.is_required',
        'c.id as course_id',
        'c.title as course_title',
        'v.module_type',
        'v.estimated_hours',
      ])
      .where('b.tenant_id', '=', actor.tenantId)
      .where('b.deleted_at', 'is', null)
      .orderBy('b.title')
      .orderBy('bi.sequence_order');
    if (onlyId) q = q.where('b.id', '=', onlyId);
    const rows = await q.execute();
    const active = await this.activeAssignments(actor.tenantId, onlyId);

    const map = new Map<string, BundleSummary>();
    for (const r of rows) {
      const b = map.get(r.id) ?? {
        id: r.id,
        title: r.title,
        description: r.description,
        targetStack: r.target_stack,
        courses: [],
        requiredHours: 0,
        optionalHours: 0,
        coursesMissingHours: 0,
        activeAssignments: active.get(r.id) ?? 0,
      };
      if (r.course_id && r.course_title) {
        // Versions published before Content Studio may carry 0 hours: treat that as "not set".
        const hours = r.estimated_hours ? Number(r.estimated_hours) : null;
        const isRequired = !!r.is_required;
        b.courses.push({ id: r.course_id, title: r.course_title, moduleType: r.module_type, estimatedHours: hours, isRequired });
        if (isRequired) {
          b.requiredHours += hours ?? 0;
          if (hours == null) b.coursesMissingHours += 1;
        } else b.optionalHours += hours ?? 0;
      }
      map.set(r.id, b);
    }
    return [...map.values()];
  }

  async get(actor: Actor, id: string): Promise<BundleDetail> {
    const [b] = await this.list(actor, id);
    if (!b) throw AppError.notFound('Bundle');
    const { courses, ...rest } = b;
    return {
      ...rest,
      items: courses.map((c) => ({
        courseId: c.id,
        title: c.title,
        moduleType: c.moduleType as ModuleTypeCode | null,
        estimatedHours: c.estimatedHours,
        isRequired: c.isRequired,
      })),
    };
  }

  async create(actor: Actor, meta: RequestMeta, input: SaveBundleInput): Promise<BundleDetail> {
    await this.checkCourses(actor, input);
    const id = newId();
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .insertInto('bundles')
        .values({ id, tenant_id: actor.tenantId, title: input.title, description: input.description, target_stack: input.targetStack, created_by: actor.userId })
        .execute();
      await this.writeItems(ctx.tx, id, input);
      await ctx.audit({ action: 'bundle.create', resourceType: 'bundle', resourceId: id, details: { ...input } });
    });
    return this.get(actor, id);
  }

  async update(actor: Actor, meta: RequestMeta, id: string, input: SaveBundleInput): Promise<BundleDetail> {
    const before = await this.get(actor, id);
    await this.checkCourses(actor, input);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .updateTable('bundles')
        .set({ title: input.title, description: input.description, target_stack: input.targetStack })
        .where('id', '=', id)
        .execute();
      await ctx.tx.deleteFrom('bundle_items').where('bundle_id', '=', id).execute();
      await this.writeItems(ctx.tx, id, input);
      await ctx.audit({
        action: 'bundle.update',
        resourceType: 'bundle',
        resourceId: id,
        details: {
          before: {
            title: before.title,
            description: before.description,
            targetStack: before.targetStack,
            items: before.items.map((i) => ({ courseId: i.courseId, isRequired: i.isRequired })),
          },
          after: input,
          note: 'Existing assignments keep their courses.',
        },
      });
    });
    return this.get(actor, id);
  }

  async remove(actor: Actor, meta: RequestMeta, id: string): Promise<void> {
    const b = await this.get(actor, id);
    if (b.activeAssignments > 0) {
      throw AppError.conflict(
        'BUNDLE_IN_USE',
        `“${b.title}” has ${b.activeAssignments} active assignment${b.activeAssignments === 1 ? '' : 's'} and cannot be deleted.`,
      );
    }
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx.updateTable('bundles').set({ deleted_at: clock.now() }).where('id', '=', id).execute();
      await ctx.audit({ action: 'bundle.delete', resourceType: 'bundle', resourceId: id, details: { title: b.title } });
    });
  }

  /** Soft-deleted bundles of the company, newest first (spec 11.1). */
  async listDeleted(actor: Actor): Promise<DeletedBundleItem[]> {
    const rows = await this.db
      .selectFrom('bundles as b')
      .select((eb) => [
        'b.id',
        'b.title',
        'b.deleted_at',
        eb.selectFrom('bundle_items as bi').select(eb.fn.countAll<number>().as('n')).whereRef('bi.bundle_id', '=', 'b.id').as('courses'),
      ])
      .where('b.tenant_id', '=', actor.tenantId)
      .where('b.deleted_at', 'is not', null)
      .orderBy('b.deleted_at', 'desc')
      .execute();
    return rows.map((r) => ({ id: r.id, title: r.title, deletedAt: new Date(r.deleted_at!).toISOString(), courseCount: Number(r.courses ?? 0) }));
  }

  /** Brings a deleted bundle back (spec 11.1). Audited as bundle.restore. */
  async restore(actor: Actor, meta: RequestMeta, id: string): Promise<BundleDetail> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const b = await ctx.tx
        .selectFrom('bundles')
        .select(['id', 'title', 'deleted_at'])
        .where('id', '=', id)
        .where('tenant_id', '=', actor.tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!b) throw AppError.notFound('Bundle');
      if (!b.deleted_at) throw AppError.conflict('NOT_DELETED', `“${b.title}” is not deleted.`);
      await ctx.tx.updateTable('bundles').set({ deleted_at: null }).where('id', '=', id).execute();
      await ctx.audit({ action: 'bundle.restore', resourceType: 'bundle', resourceId: id, details: { title: b.title, deletedAt: new Date(b.deleted_at).toISOString() } });
    });
    return this.get(actor, id);
  }

  /** Only published, non-deleted courses of the same company can be put in a bundle. */
  private async checkCourses(actor: Actor, input: SaveBundleInput) {
    const ids = input.items.map((i) => i.courseId);
    if (ids.length === 0) return;
    const ok = await this.db
      .selectFrom('courses')
      .select('id')
      .where('tenant_id', '=', actor.tenantId)
      .where('id', 'in', ids)
      .where('deleted_at', 'is', null)
      .where('current_version_id', 'is not', null)
      .execute();
    const found = new Set(ok.map((r) => r.id));
    const bad = ids.filter((i) => !found.has(i));
    if (bad.length > 0) {
      throw AppError.unprocessable('COURSE_NOT_PUBLISHED', 'Only published courses can be added to a bundle.', { courseIds: bad });
    }
  }

  private async writeItems(tx: Parameters<Parameters<UnitOfWork['run']>[2]>[0]['tx'], bundleId: string, input: SaveBundleInput) {
    if (input.items.length === 0) return;
    await tx
      .insertInto('bundle_items')
      .values(input.items.map((i, n) => ({ id: newId(), bundle_id: bundleId, course_id: i.courseId, sequence_order: n + 1, is_required: i.isRequired })))
      .execute();
  }

  private async activeAssignments(tenantId: string, onlyId?: string): Promise<Map<string, number>> {
    let q = this.db
      .selectFrom('assignments')
      .select(['bundle_id', (eb) => eb.fn.countAll<number>().as('n')])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'ACTIVE')
      .where('deleted_at', 'is', null)
      .groupBy('bundle_id');
    if (onlyId) q = q.where('bundle_id', '=', onlyId);
    return new Map((await q.execute()).map((r) => [r.bundle_id, Number(r.n)]));
  }
}
