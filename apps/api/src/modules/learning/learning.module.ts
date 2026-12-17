import { Module } from '@nestjs/common';
import { AttemptLimitService } from './attempt-limit.service';
import { AttemptService } from './attempt.service';
import { EnrollmentController } from './enrollment.controller';
import { LearningController } from './learning.controller';
import { LearningService } from './learning.service';

/** My Learning: course players, viewing progress and test attempts (ADR-013). */
@Module({ controllers: [LearningController, EnrollmentController], providers: [LearningService, AttemptService, AttemptLimitService], exports: [LearningService, AttemptService] })
export class LearningModule {}
