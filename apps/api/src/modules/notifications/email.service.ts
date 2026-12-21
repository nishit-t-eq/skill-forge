import { Inject, Injectable } from '@nestjs/common';
import {
  EMAIL_STATUSES,
  type EmailNotificationItem,
  type EmailSkipReason,
  type EmailStatus,
  type EmailStatusResponse,
  type EmailTemplate,
  type EmailTestResult,
  type NotificationSettings,
  type NotificationSettingsInput,
} from '@skillforge/shared';
import { sql } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import { EmailNotifier } from './email-notifier';
import { clock } from '../../common/clock';

const RECENT_LIMIT = 50;

/** The admin email panel, the test email and one's own notification setting (ADR-021). */
@Injectable()
export class EmailService {
  constructor(
    @Inject(DB) private readonly db: DB,
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly uow: UnitOfWork,
    private readonly notifier: EmailNotifier,
  ) {}

  /** Email on or off, the settings without the user name or password, and the last 50 emails of this company. */
  async status(actor: Actor): Promise<EmailStatusResponse> {
    const [recent, counts] = await Promise.all([
      this.db
        .selectFrom('email_notifications as n')
        .innerJoin('users as u', 'u.id', 'n.user_id')
        .select(['n.id', 'n.template', 'n.status', 'n.skip_reason', 'n.tries', 'n.last_error', 'n.created_at', 'n.sent_at', 'u.id as user_id', 'u.full_name', 'u.email'])
        .where('n.tenant_id', '=', actor.tenantId)
        .orderBy('n.created_at', 'desc')
        .orderBy('n.id', 'desc')
        .limit(RECENT_LIMIT)
        .execute(),
      this.db
        .selectFrom('email_notifications')
        .select(['status', sql<number>`COUNT(*)`.as('n')])
        .where('tenant_id', '=', actor.tenantId)
        .where('created_at', '>=', new Date(clock.ms() - 7 * 86400_000))
        .groupBy('status')
        .execute(),
    ]);
    const last7Days = Object.fromEntries(EMAIL_STATUSES.map((s) => [s, 0])) as Record<EmailStatus, number>;
    for (const c of counts) last7Days[c.status] = Number(c.n);
    return {
      enabled: this.notifier.enabled,
      settings: {
        host: this.config.SMTP_HOST ?? null,
        port: this.config.SMTP_PORT,
        secure: this.config.SMTP_SECURE,
        from: this.config.MAIL_FROM ?? null,
        signsIn: Boolean(this.config.SMTP_USER),
        maxPerMinute: this.config.MAIL_MAX_PER_MINUTE,
      },
      last7Days,
      recent: recent.map(
        (r): EmailNotificationItem => ({
          id: r.id,
          template: r.template as EmailTemplate,
          status: r.status,
          skipReason: r.skip_reason as EmailSkipReason | null,
          recipient: { id: r.user_id, fullName: r.full_name, email: r.email },
          tries: r.tries,
          lastError: r.last_error,
          createdAt: new Date(r.created_at).toISOString(),
          sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : null,
        }),
      ),
    };
  }

  /** Sends a test email to the signed-in admin now. Audited as email.test, whether it worked or not. */
  async sendTest(actor: Actor, meta: RequestMeta): Promise<EmailTestResult> {
    if (!this.notifier.enabled) {
      throw AppError.unprocessable('EMAIL_OFF', 'Email is off. Set SMTP_HOST and MAIL_FROM in the settings file, then restart SkillForge.');
    }
    const result = await this.notifier.sendTest(actor.tenantId, actor.userId);
    await this.uow.run(toUowActor(actor), meta, (ctx) =>
      ctx.audit({ action: 'email.test', resourceType: 'user', resourceId: actor.userId, details: { status: result.status, error: result.error } }),
    );
    return result;
  }

  async mySettings(actor: Actor): Promise<NotificationSettings> {
    const u = await this.db.selectFrom('users').select('email_notifications').where('id', '=', actor.userId).where('tenant_id', '=', actor.tenantId).executeTakeFirst();
    if (!u) throw AppError.notFound('User');
    return { emailTraining: Boolean(u.email_notifications), emailEnabled: this.notifier.enabled };
  }

  /** Changes one's own "Email me about my training". Audited as user.notification_settings. */
  async updateMySettings(actor: Actor, meta: RequestMeta, input: NotificationSettingsInput): Promise<NotificationSettings> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const u = await ctx.tx
        .selectFrom('users')
        .select('email_notifications')
        .where('id', '=', actor.userId)
        .where('tenant_id', '=', actor.tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!u) throw AppError.notFound('User');
      await ctx.tx.updateTable('users').set({ email_notifications: input.emailTraining ? 1 : 0 }).where('id', '=', actor.userId).execute();
      await ctx.audit({
        action: 'user.notification_settings',
        resourceType: 'user',
        resourceId: actor.userId,
        details: { emailTraining: { before: Boolean(u.email_notifications), after: input.emailTraining } },
      });
    });
    return { emailTraining: input.emailTraining, emailEnabled: this.notifier.enabled };
  }
}
