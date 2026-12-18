import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import {
  createCourseSchema,
  updateCourseDetailsSchema,
  updateDraftSchema,
  type CourseDetail,
  type DeletedCourseItem,
  type CourseListItem,
  type CourseVersionDetail,
  type CourseVersionItem,
} from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { CourseService } from './course.service';

const uuid = new ParseUUIDPipe();

@Controller('courses')
@RequirePermission('content:manage')
export class CourseController {
  constructor(private readonly courses: CourseService) {}

  @Get()
  list(@CurrentActor() actor: Actor): Promise<CourseListItem[]> {
    return this.courses.list(actor);
  }

  /** Deleted courses, for the Archived / Deleted view. Declared before ':id'. */
  @Get('deleted')
  deleted(@CurrentActor() actor: Actor): Promise<DeletedCourseItem[]> {
    return this.courses.listDeleted(actor);
  }

  /** Audited as course.restore. */
  @Post(':id/restore')
  @HttpCode(200)
  restore(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<CourseDetail> {
    return this.courses.restore(actor, meta, id);
  }

  @Post()
  create(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<CourseDetail> {
    return this.courses.create(actor, meta, parse(createCourseSchema, body));
  }

  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<CourseDetail> {
    return this.courses.get(actor, id);
  }

  @Put(':id')
  update(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<CourseDetail> {
    return this.courses.updateDetails(actor, meta, id, parse(updateCourseDetailsSchema, body));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<void> {
    return this.courses.remove(actor, meta, id);
  }

  @Put(':id/draft')
  saveDraft(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<CourseDetail> {
    return this.courses.saveDraft(actor, meta, id, parse(updateDraftSchema, body));
  }

  @Post(':id/draft/discard')
  @HttpCode(200)
  discard(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<CourseDetail> {
    return this.courses.discardDraft(actor, meta, id);
  }

  /** Needs `course:publish` as well as `content:manage` (checked in the service). */
  @RequirePermission('course:publish')
  @Post(':id/publish')
  @HttpCode(200)
  publish(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<CourseDetail> {
    return this.courses.publish(actor, meta, id);
  }

  @Get(':id/versions')
  versions(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<CourseVersionItem[]> {
    return this.courses.versions(actor, id);
  }

  @Get(':id/versions/:n')
  version(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Param('n', ParseIntPipe) n: number): Promise<CourseVersionDetail> {
    return this.courses.version(actor, id, n);
  }
}
