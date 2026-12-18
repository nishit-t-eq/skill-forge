import { Module } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import { MatrixModule } from '../matrix/matrix.module';
import { ApiKeyService } from './api-key.service';
import { ApiKeyAdminController, IntegrationsController, WebhookAdminController } from './integrations.controller';
import { TrainingStatusService } from './training-status.service';
import { WebhookDispatcher } from './webhook-dispatcher';
import { WebhookService } from './webhook.service';

/** Integration API (ADR-023): API keys, resource sync, training status and webhooks. Webhooks are sent by the worker. */
@Module({
  imports: [MatrixModule],
  controllers: [IntegrationsController, ApiKeyAdminController, WebhookAdminController],
  providers: [
    ApiKeyService,
    TrainingStatusService,
    WebhookService,
    { provide: WebhookDispatcher, inject: [DB, CONFIG], useFactory: (db: DB, config: AppConfig) => WebhookDispatcher.fromConfig(db, config) },
  ],
})
export class IntegrationsModule {}
