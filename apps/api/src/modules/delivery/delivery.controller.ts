import { Body, Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { createAssignmentSchema, previewAssignmentSchema, type AssignmentPreviewResponse, type MyAssignment } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { NoAuditNeeded } from '../../common/audit-context';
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

  /** Finish dates per employee, before assigning (spec 4.8). Reads only. */
  @RequirePermission('assignment:create')
  @NoAuditNeeded('Preview only; nothing is saved')
  @Post('assignments/preview')
  @HttpCode(200)
  preview(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<AssignmentPreviewResponse> {
    return this.assignments.preview(actor, parse(previewAssignmentSchema, body));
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
        'e.id as enrollmentId',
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
      a.courses.push({ courseId: r.courseId, enrollmentId: r.enrollmentId, title: r.courseTitle, moduleType: r.module_type, status: r.enrollmentStatus, progressPct: Number(r.progress_pct) });
      map.set(r.id, a);
    }
    for (const a of map.values()) {
      a.progressPct = Math.round(a.courses.reduce((s, c) => s + c.progressPct, 0) / Math.max(1, a.courses.length));
    }
    return [...map.values()];
  }
}
