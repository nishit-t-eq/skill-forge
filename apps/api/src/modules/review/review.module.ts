import { Module } from '@nestjs/common';
import { CertificatesModule } from '../certificates/certificates.module';
import { LearningModule } from '../learning/learning.module';
import { ReviewController } from './review.controller';
import { ReviewService } from './review.service';

/** The review queue for flagged proctored attempts (ADR-024). */
@Module({ imports: [LearningModule, CertificatesModule], controllers: [ReviewController], providers: [ReviewService] })
export class ReviewModule {}
