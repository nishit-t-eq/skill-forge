import { Module } from '@nestjs/common';
import { TrackerSyncController } from './tracker-sync.controller';
import { TrackerSyncService } from './tracker-sync.service';

/** Resource tracker sync, admin side (ADR-033). The timer is in the worker; the client is provided by IamModule. */
@Module({
  controllers: [TrackerSyncController],
  providers: [TrackerSyncService],
})
export class TrackerModule {}
