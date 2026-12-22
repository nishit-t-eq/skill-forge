import { Module } from '@nestjs/common';
import { ContentModule } from '../content/content.module';
import { SubmissionController } from './submission.controller';
import { SubmissionService } from './submission.service';

/** Homework hand-in files (Content Studio Part 4b, ADR-025). */
@Module({ imports: [ContentModule], controllers: [SubmissionController], providers: [SubmissionService] })
export class HomeworkModule {}
