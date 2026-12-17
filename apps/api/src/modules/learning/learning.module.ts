import { Module } from '@nestjs/common';
import { AttemptService } from './attempt.service';
import { LearningController } from './learning.controller';
import { LearningService } from './learning.service';

/** My Learning: course players, viewing progress and test attempts (ADR-013). */
@Module({ controllers: [LearningController], providers: [LearningService, AttemptService], exports: [LearningService, AttemptService] })
export class LearningModule {}
