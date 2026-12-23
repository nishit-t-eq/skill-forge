import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import {
  createPersonSchema,
  listPeopleQuerySchema,
  setPersonRolesSchema,
  updatePersonSchema,
  type OffboardResult,
  type PeoplePage,
  type PersonDetail,
  type PersonWithPassword,
} from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, RateLimited, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { PeopleService } from './people.service';

const uuid = new ParseUUIDPipe();

/** The People screen (ADR-030): people, their roles, leavers. */
@Controller('people')
export class PeopleController {
  constructor(private readonly people: PeopleService) {}

  @RequirePermission('user:manage')
  @Get()
  list(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<PeoplePage> {
    return this.people.list(actor, parse(listPeopleQuerySchema, query));
  }

  @RequirePermission('user:manage')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<PersonDetail> {
    return this.people.get(actor, id);
  }

  /** Adds one person with a temporary password, returned once. */
  @RequirePermission('user:manage')
  @RateLimited('auth')
  @Post()
  create(@CurrentActor() actor: Actor, @Body() body: unknown, @ReqMeta() meta: RequestMeta): Promise<PersonWithPassword> {
    return this.people.create(actor, parse(createPersonSchema, body), meta);
  }

  @RequirePermission('user:manage')
  @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Body() body: unknown, @ReqMeta() meta: RequestMeta): Promise<PersonDetail> {
    return this.people.update(actor, id, parse(updatePersonSchema, body), meta);
  }

  @RequirePermission('user:manage')
  @Put(':id/roles')
  setRoles(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Body() body: unknown, @ReqMeta() meta: RequestMeta): Promise<PersonDetail> {
    return this.people.setRoles(actor, id, parse(setPersonRolesSchema, body), meta);
  }

  /** Deactivates a leaver: signed out at once, open assignments cancelled, reports moved up. History is kept. */
  @RequirePermission('user:manage')
  @Post(':id/offboard')
  @HttpCode(200)
  offboard(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @ReqMeta() meta: RequestMeta): Promise<OffboardResult> {
    return this.people.offboard(actor, id, meta);
  }

  /** Makes a person active again with a temporary password, returned once. Cancelled assignments stay cancelled. */
  @RequirePermission('user:manage')
  @RateLimited('auth')
  @Post(':id/reactivate')
  @HttpCode(200)
  reactivate(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @ReqMeta() meta: RequestMeta): Promise<PersonWithPassword> {
    return this.people.reactivate(actor, id, meta);
  }
}
