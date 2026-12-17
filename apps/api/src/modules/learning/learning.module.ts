import { Module } from '@nestjs/common';
import { LearningController } from './learning.controller';
import { LearningService } from './learning.service';

/** My Learning: course players, viewing progress and, from Q7, test attempts (ADR-013). */
@Module({ controllers: [LearningController], providers: [LearningService], exports: [LearningService] })
export class LearningModule {}
