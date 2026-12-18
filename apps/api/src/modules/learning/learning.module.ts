import { Module } from '@nestjs/common';
import { AttemptLimitService } from './attempt-limit.service';
import { AttemptService } from './attempt.service';
import { EnrollmentController } from './enrollment.controller';
import { FlashcardService } from './flashcard.service';
import { GuidedService } from './guided.service';
import { LearningRecordService } from './learning-record.service';
import { LearningController } from './learning.controller';
import { LearningService } from './learning.service';

/** My Learning: course players, viewing progress, test attempts (ADR-013), flashcards and guided steps (ADR-017). */
@Module({ controllers: [LearningController, EnrollmentController], providers: [LearningService, AttemptService, AttemptLimitService, FlashcardService, GuidedService, LearningRecordService], exports: [LearningService, AttemptService] })
export class LearningModule {}
