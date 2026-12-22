import { Module } from '@nestjs/common';
import { ContentModule } from '../content/content.module';
import { UploadLimiter } from '../content/upload-limiter';
import { LearningModule } from '../learning/learning.module';
import { ScormAuthorController, ScormContentController, ScormLearnerController, ScormSettingsController } from './scorm.controller';
import { ScormPackageService } from './scorm-package.service';
import { ScormPlayerService } from './scorm-player.service';
import { ScormSettingsService } from './scorm-settings.service';
import { ScormTokenService } from './scorm-token';

/** SCORM 2004 and 1.2 packages: upload, preview, launch, commits and package files (master spec 5.3, ADR-026). */
@Module({
  imports: [ContentModule, LearningModule],
  controllers: [ScormAuthorController, ScormLearnerController, ScormContentController, ScormSettingsController],
  providers: [ScormPackageService, ScormPlayerService, ScormSettingsService, ScormTokenService, UploadLimiter],
})
export class ScormModule {}
