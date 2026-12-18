import { Module } from '@nestjs/common';
import { RetentionController } from './retention.controller';
import { RetentionService } from './retention.service';

/** Data retention console (ADR-022). Purges run in the worker. */
@Module({
  controllers: [RetentionController],
  providers: [RetentionService],
})
export class RetentionModule {}
