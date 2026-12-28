import { Module } from '@nestjs/common';
import { CertificatesModule } from '../certificates/certificates.module';
import { AttemptLimitService } from './attempt-limit.service';
import { AttemptPdfService } from './attempt-pdf.service';
import { AttemptService } from './attempt.service';
import { EnrollmentController } from './enrollment.controller';
import { FlashcardService } from './flashcard.service';
import { GuidedService } from './guided.service';
import { LearningRecordService } from './learning-record.service';
import { LearningController } from './learning.controller';
import { LearningService } from './learning.service';
import { ProctoringService } from './proctoring.service';

/** My Learning: course players, viewing progress, test attempts (ADR-013), flashcards and guided steps (ADR-017). */
@Module({ imports: [CertificatesModule], controllers: [LearningController, EnrollmentController], providers: [LearningService, AttemptService, AttemptPdfService, ProctoringService, AttemptLimitService, FlashcardService, GuidedService, LearningRecordService], exports: [LearningService, AttemptService, AttemptPdfService] })
export class LearningModule {}
