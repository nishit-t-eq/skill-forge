import { Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { createHolidaySchema, holidayQuerySchema, type HolidaySourceResponse, type PublicHoliday } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { Authenticated, CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { HolidayService } from './holiday.service';
import { companyToday } from '../../common/company-time';
import { DB } from '../../db/database';

@Controller('holidays')
export class HolidayController {
  constructor(
    private readonly holidays: HolidayService,
    @Inject(DB) private readonly db: DB,
  ) {}

  /** Any signed-in user may read the company calendar. Defaults to the current year in the company time zone. */
  @Authenticated()
  @Get()
  async list(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<PublicHoliday[]> {
    const { year = Number((await companyToday(this.db, actor.tenantId)).slice(0, 4)) } = parse(holidayQuerySchema, query);
    return this.holidays.between(actor.tenantId, `${year}-01-01`, `${year}-12-31`);
  }

  /** Whether holidays come from the resource tracker (the screen is then read-only). */
  @Authenticated()
  @Get('source')
  source(@CurrentActor() actor: Actor): Promise<HolidaySourceResponse> {
    return this.holidays.source(actor.tenantId);
  }

  @RequirePermission('holiday:manage')
  @Post()
  create(@CurrentActor() actor: Actor, @Body() body: unknown, @ReqMeta() meta: RequestMeta) {
    return this.holidays.create(actor, parse(createHolidaySchema, body), meta);
  }

  @RequirePermission('holiday:manage')
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentActor() actor: Actor, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta) {
    await this.holidays.remove(actor, id, meta);
  }
}
