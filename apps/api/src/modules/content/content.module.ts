import { Module } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../../config/config';
import { IamModule } from '../iam/iam.module';
import { AssetController } from './asset.controller';
import { AssetService } from './asset.service';
import { BundleController } from './bundle.controller';
import { BundleService } from './bundle.service';
import { CourseController } from './course.controller';
import { CourseService } from './course.service';
import { VIRUS_SCANNER, virusScannerFor } from './storage/clamav.client';
import { FILE_STORAGE } from './storage/file-storage';
import { LocalDiskStorage } from './storage/local-disk.storage';
import { QuestionController } from './question.controller';
import { QuestionService } from './question.service';
import { UploadLimiter } from './upload-limiter';

/** Content Studio: files, courses, versions and bundles (spec 2026-12-16, ADR-011/012). */
@Module({
  imports: [IamModule],
  controllers: [AssetController, CourseController, BundleController, QuestionController],
  providers: [
    { provide: FILE_STORAGE, inject: [CONFIG], useFactory: (config: AppConfig) => new LocalDiskStorage(config.FILE_STORAGE_DIR) },
    // Homework hand-in scan (ADR-029): null while CLAMAV_HOST is empty.
    { provide: VIRUS_SCANNER, inject: [CONFIG], useFactory: (config: AppConfig) => virusScannerFor(config) },
    AssetService,
    UploadLimiter,
    CourseService,
    BundleService,
    QuestionService,
  ],
  exports: [FILE_STORAGE, VIRUS_SCANNER, AssetService, CourseService, BundleService, QuestionService, UploadLimiter],
})
export class ContentModule {}
