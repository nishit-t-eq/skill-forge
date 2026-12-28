import { DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AllExceptionsFilter } from './common/exception.filter';
import { CoreModule } from './common/core.module';
import type { AppConfig } from './config/config';
import { AuditController } from './modules/audit/audit.controller';
import { ContentModule } from './modules/content/content.module';
import { CertificatesModule } from './modules/certificates/certificates.module';
import { CalendarModule } from './modules/calendar/calendar.module';
import { DeliveryModule } from './modules/delivery/delivery.module';
import { DirectoryModule } from './modules/directory/directory.module';
import { TrackerModule } from './modules/integrations/tracker/tracker.module';
import { HealthController } from './modules/health/health.controller';
import { AuthGuard, PolicyGuard, RateLimitGuard } from './modules/iam/guards';
import { IamModule } from './modules/iam/iam.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { IntegrityModule } from './modules/integrity/integrity.module';
import { HomeworkModule } from './modules/homework/homework.module';
import { ReviewModule } from './modules/review/review.module';
import { LearningModule } from './modules/learning/learning.module';
import { MatrixModule } from './modules/matrix/matrix.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { ReportsModule } from './modules/reports/reports.module';
import { RetentionModule } from './modules/retention/retention.module';
import { ScormModule } from './modules/scorm/scorm.module';
import { CompanySettingsController } from './modules/org/company-settings.controller';
import { CompanySettingsService } from './modules/org/company-settings.service';
import { OrgController } from './modules/org/org.controller';
import { PeopleImportController } from './modules/org/people-import.controller';
import { PeopleImportService } from './modules/org/people-import.service';
import { PeopleController } from './modules/org/people.controller';
import { PeopleService } from './modules/org/people.service';
import { OpenApiController } from './openapi/openapi.controller';

@Module({})
export class AppModule {
  static forConfig(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [CoreModule.forConfig(config), IamModule, CalendarModule, MatrixModule, DeliveryModule, ContentModule, LearningModule, CertificatesModule, ReportsModule, NotificationsModule, RetentionModule, IntegrationsModule, IntegrityModule, ReviewModule, DirectoryModule, TrackerModule, HomeworkModule, ScormModule],
      controllers: [HealthController, CompanySettingsController, OrgController, PeopleImportController, PeopleController, AuditController, OpenApiController],
      providers: [
        CompanySettingsService,
        PeopleImportService,
        PeopleService,
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        // Order matters: rate limit, then authenticate, then authorise.
        { provide: APP_GUARD, useExisting: RateLimitGuard },
        { provide: APP_GUARD, useExisting: AuthGuard },
        { provide: APP_GUARD, useExisting: PolicyGuard },
      ],
    };
  }
}
