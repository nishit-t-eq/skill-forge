import { Module } from '@nestjs/common';
import { IntegrityController } from './integrity.controller';
import { IntegrityPolicyService } from './integrity-policy.service';

/** Exam integrity settings (ADR-024). Scoring and the exam lock are plain code used by My Learning and the worker. */
@Module({ controllers: [IntegrityController], providers: [IntegrityPolicyService] })
export class IntegrityModule {}
