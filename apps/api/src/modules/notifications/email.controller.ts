import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { notificationSettingsSchema, type EmailStatusResponse, type EmailTestResult, type NotificationSettings } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { Authenticated, CurrentActor, RateLimited, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { EmailService } from './email.service';

/** Email notifications (ADR-021): the Super Admin panel and the test email. */
@Controller('admin/email')
export class EmailAdminController {
  constructor(private readonly email: EmailService) {}

  @RequirePermission('integration:manage')
  @Get()
  status(@CurrentActor() actor: Actor): Promise<EmailStatusResponse> {
    return this.email.status(actor);
  }

  @RequirePermission('integration:manage')
  @RateLimited('email-test')
  @Post('test')
  @HttpCode(200)
  test(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta): Promise<EmailTestResult> {
    return this.email.sendTest(actor, meta);
  }
}

/** One's own notification choices. */
@Controller('my/notification-settings')
export class MyNotificationSettingsController {
  constructor(private readonly email: EmailService) {}

  @Authenticated()
  @Get()
  get(@CurrentActor() actor: Actor): Promise<NotificationSettings> {
    return this.email.mySettings(actor);
  }

  @Authenticated()
  @Put()
  update(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<NotificationSettings> {
    return this.email.updateMySettings(actor, meta, parse(notificationSettingsSchema, body));
  }
}
