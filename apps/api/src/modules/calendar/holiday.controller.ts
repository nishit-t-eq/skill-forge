import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { createHolidaySchema, holidayQuerySchema, type PublicHoliday } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { Authenticated, CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { HolidayService } from './holiday.service';
import { clock } from '../../common/clock';

@Controller('holidays')
export class HolidayController {
  constructor(private readonly holidays: HolidayService) {}

  /** Any signed-in user may read the company calendar. Defaults to the current year. */
  @Authenticated()
  @Get()
  list(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<PublicHoliday[]> {
    const { year = clock.now().getUTCFullYear() } = parse(holidayQuerySchema, query);
    return this.holidays.between(actor.tenantId, `${year}-01-01`, `${year}-12-31`);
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
