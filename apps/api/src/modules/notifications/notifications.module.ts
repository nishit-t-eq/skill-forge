import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import { EmailAdminController, MyNotificationSettingsController } from './email.controller';
import { EmailNotifier } from './email-notifier';
import { EmailService } from './email.service';

/** Email notifications (ADR-021). Sending runs in the worker; the API has the admin panel, test email and settings. */
@Module({
  controllers: [EmailAdminController, MyNotificationSettingsController],
  providers: [{ provide: EmailNotifier, inject: [DB, CONFIG], useFactory: (db: DB, config: AppConfig) => EmailNotifier.fromConfig(db, config) }, EmailService],
})
export class NotificationsModule implements OnApplicationShutdown {
  constructor(@Inject(EmailNotifier) private readonly notifier: EmailNotifier) {}

  onApplicationShutdown() {
    this.notifier.transport?.close?.();
  }
}
