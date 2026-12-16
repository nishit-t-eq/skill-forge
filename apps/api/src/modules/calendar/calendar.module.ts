import { Global, Module } from '@nestjs/common';
import { HolidayController } from './holiday.controller';
import { HolidayService } from './holiday.service';

/** Working calendar (ADR-008). Global so the matrix and scheduling can read holidays. */
@Global()
@Module({ controllers: [HolidayController], providers: [HolidayService], exports: [HolidayService] })
export class CalendarModule {}
