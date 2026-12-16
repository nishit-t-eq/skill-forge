import { Body, Controller, Get, Inject, Post } from '@nestjs/common';
import { createAssignmentSchema, type BundleSummary, type MyAssignment } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { DB } from '../../db/database';
import { AssignmentService } from './assignment.service';

@Controller()
export class DeliveryController {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly assignments: AssignmentService,
  ) {}

  @RequirePermission('bundle:read')
  @Get('bundles')
  async bundles(@CurrentActor() actor: Actor): Promise<BundleSummary[]> {
    const rows = await this.db
      .selectFrom('bundles as b')
      .leftJoin('bundle_items as bi', 'bi.bundle_id', 'b.id')
      .leftJoin('courses as c', 'c.id', 'bi.course_id')
      .leftJoin('course_versions as v', 'v.id', 'c.current_version_id')
      .select(['b.id', 'b.title', 'b.description', 'b.target_stack', 'c.id as courseId', 'c.title as courseTitle', 'v.module_type'])
      .where('b.tenant_id', '=', actor.tenantId)
      .where('b.deleted_at', 'is', null)
      .orderBy('b.title')
      .orderBy('bi.sequence_order')
      .execute();
    const map = new Map<string, BundleSummary>();
    for (const r of rows) {
      const b = map.get(r.id) ?? { id: r.id, title: r.title, description: r.description, targetStack: r.target_stack, courses: [] };
      if (r.courseId && r.courseTitle) b.courses.push({ id: r.courseId, title: r.courseTitle, moduleType: r.module_type });
      map.set(r.id, b);
    }
    return [...map.values()];
  }

  @RequirePermission('assignment:create')
  @Post('assignments')
  create(@CurrentActor() actor: Actor, @Body() body: unknown, @ReqMeta() meta: RequestMeta) {
    return this.assignments.create(actor, parse(createAssignmentSchema, body), meta);
  }

  @RequirePermission('learning:self')
  @Get('me/assignments')
  async mine(@CurrentActor() actor: Actor): Promise<MyAssignment[]> {
    const rows = await this.db
      .selectFrom('assignments as a')
      .innerJoin('bundles as b', 'b.id', 'a.bundle_id')
      .innerJoin('enrollments as e', 'e.assignment_id', 'a.id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .innerJoin('course_versions as v', 'v.id', 'e.course_version_id')
      .leftJoin('bundle_items as bi', (j) => j.onRef('bi.bundle_id', '=', 'a.bundle_id').onRef('bi.course_id', '=', 'e.course_id'))
      .select([
        'a.id',
        'b.title as bundleTitle',
        'a.reason',
        'a.due_date',
        'a.status',
        'a.created_at',
        'c.id as courseId',
        'c.title as courseTitle',
        'v.module_type',
        'e.status as enrollmentStatus',
        'e.progress_pct',
      ])
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.assignee_id', '=', actor.userId)
      .where('a.deleted_at', 'is', null)
      .where('a.status', 'in', ['ACTIVE', 'COMPLETED'])
      .orderBy('a.due_date')
      .orderBy('bi.sequence_order')
      .execute();
    const map = new Map<string, MyAssignment>();
    for (const r of rows) {
      const a =
        map.get(r.id) ??
        ({ id: r.id, bundleTitle: r.bundleTitle, reason: r.reason, dueDate: r.due_date, status: r.status, progressPct: 0, courses: [] } as MyAssignment);
      a.courses.push({ courseId: r.courseId, title: r.courseTitle, moduleType: r.module_type, status: r.enrollmentStatus, progressPct: Number(r.progress_pct) });
      map.set(r.id, a);
    }
    for (const a of map.values()) {
      a.progressPct = Math.round(a.courses.reduce((s, c) => s + c.progressPct, 0) / Math.max(1, a.courses.length));
    }
    return [...map.values()];
  }
}
