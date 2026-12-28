import { Module } from '@nestjs/common';
import { CertificatesModule } from '../certificates/certificates.module';
import { ContentModule } from '../content/content.module';
import { LearningModule } from '../learning/learning.module';
import { ReviewController } from './review.controller';
import { ReviewPdfService } from './review-pdf.service';
import { ReviewService } from './review.service';

/** The review queue for flagged proctored attempts (ADR-024) and written work to grade (ADR-025). */
@Module({ imports: [LearningModule, CertificatesModule, ContentModule], controllers: [ReviewController], providers: [ReviewService, ReviewPdfService], exports: [ReviewService] })
export class ReviewModule {}
