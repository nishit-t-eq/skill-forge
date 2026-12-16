import { Global, Module } from '@nestjs/common';
import { HolidayController } from './holiday.controller';
import { HolidayService } from './holiday.service';
import { WorkPatternController } from './work-pattern.controller';
import { WorkPatternService } from './work-pattern.service';

/**
 * Working calendar: company holidays (ADR-008) and per-employee working hours (ADR-009).
 * Global so the matrix and scheduling read capacity from one place.
 */
@Global()
@Module({
  controllers: [HolidayController, WorkPatternController],
  providers: [HolidayService, WorkPatternService],
  exports: [HolidayService, WorkPatternService],
})
export class CalendarModule {}
