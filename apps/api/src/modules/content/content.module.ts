import { Module } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../../config/config';
import { IamModule } from '../iam/iam.module';
import { AssetController } from './asset.controller';
import { AssetService } from './asset.service';
import { FILE_STORAGE } from './storage/file-storage';
import { LocalDiskStorage } from './storage/local-disk.storage';

/** Content Studio: files, courses, versions and bundles (spec 2026-12-16, ADR-011/012). */
@Module({
  imports: [IamModule],
  controllers: [AssetController],
  providers: [
    { provide: FILE_STORAGE, inject: [CONFIG], useFactory: (config: AppConfig) => new LocalDiskStorage(config.FILE_STORAGE_DIR) },
    AssetService,
  ],
  exports: [FILE_STORAGE, AssetService],
})
export class ContentModule {}
