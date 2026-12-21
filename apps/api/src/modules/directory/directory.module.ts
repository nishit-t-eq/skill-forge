import { Module } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../../config/config';
import { DirectorySyncController } from './directory-sync.controller';
import { DIRECTORY_SOURCE, directorySourceFromConfig, DirectorySyncService } from './directory-sync.service';

/** Google Directory sync (ADR-027). The nightly run is in the worker. */
@Module({
  controllers: [DirectorySyncController],
  providers: [DirectorySyncService, { provide: DIRECTORY_SOURCE, inject: [CONFIG], useFactory: (config: AppConfig) => directorySourceFromConfig(config) }],
  exports: [DIRECTORY_SOURCE],
})
export class DirectoryModule {}
