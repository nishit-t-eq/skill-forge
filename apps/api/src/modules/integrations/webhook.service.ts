import { Inject, Injectable } from '@nestjs/common';
import {
  WEBHOOK_EVENT_LABELS,
  WEBHOOK_EVENTS,
  WEBHOOK_LATER_EVENTS,
  WEBHOOK_RECENT_DELIVERIES,
  webhookUrlProblem,
  type CreateWebhookInput,
  type UpdateWebhookInput,
  type WebhookDeliveriesResponse,
  type WebhookEndpointItem,
  type WebhookEvent,
  type WebhookListResponse,
  type WebhookWithSecret,
} from '@skillforge/shared';
import { sql, type Updateable } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork, type UowContext } from '../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import type { WebhookSubscriptionsTable } from '../../db/types';
import { newId } from '../../db/ids';
import { checkTargetAddress } from './ssrf';
import { WebhookDispatcher, type SendOutcome } from './webhook-dispatcher';
import { encryptWebhookSecret, generateWebhookSecret, webhookEncryptionKey } from './webhook-secret';
import { clock } from '../../common/clock';

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** Super Admin management of webhook endpoints (ADR-023). Sending runs in the worker (WebhookDispatcher). */
@Injectable()
export class WebhookService {
  private readonly key: Buffer;

  constructor(
    @Inject(DB) private readonly db: DB,
    @Inject(CONFIG) config: AppConfig,
    private readonly uow: UnitOfWork,
    private readonly dispatcher: WebhookDispatcher,
  ) {
    this.key = webhookEncryptionKey(config.CERT_SIGNING_SECRET);
  }

  /** Refuses addresses that are not https, or that point to private, loopback, link-local or metadata addresses. */
  private async checkUrl(url: string): Promise<void> {
    const problem =
      webhookUrlProblem(url, { allowHttpLocalhost: this.dispatcher.allowHttpLocalhost }) ?? (await checkTargetAddress(url, this.dispatcher.policy));
    if (problem) throw AppError.unprocessable('WEBHOOK_URL_NOT_ALLOWED', problem, { field: 'url' });
  }

  async list(actor: Actor): Promise<WebhookListResponse> {
    const rows = await this.db
      .selectFrom('webhook_subscriptions')
      .select(['id', 'name', 'target_url', 'event_types', 'is_active', 'disabled_reason', 'disabled_at', 'consecutive_failures', 'created_at'])
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at')
      .execute();
    const last = rows.length === 0 ? [] : await this.db
      .selectFrom('webhook_deliveries as d')
      .innerJoin(
        (eb) => eb.selectFrom('webhook_deliveries').select(['subscription_id', sql<number>`MAX(id)`.as('max_id')]).where('subscription_id', 'in', rows.map((r) => r.id)).where('attempts', '>', 0).groupBy('subscription_id').as('m'),
        (j) => j.onRef('m.max_id', '=', 'd.id'),
      )
      .select(['d.subscription_id', 'd.status', 'd.last_status_code', 'd.last_attempt_at', 'd.created_at'])
      .execute();
    const lastBySub = new Map(last.map((l) => [l.subscription_id, l]));
    return {
      endpoints: rows.map((r): WebhookEndpointItem => {
        const l = lastBySub.get(r.id);
        return {
          id: r.id,
          name: r.name,
          url: r.target_url,
          events: (Array.isArray(r.event_types) ? r.event_types : []).filter((e): e is WebhookEvent => (WEBHOOK_EVENTS as readonly string[]).includes(e)),
          active: Boolean(r.is_active),
          disabledReason: r.disabled_reason === 'TOO_MANY_FAILURES' ? 'TOO_MANY_FAILURES' : null,
          disabledAt: iso(r.disabled_at),
          consecutiveFailures: r.consecutive_failures,
          createdAt: iso(r.created_at)!,
          lastDelivery: l ? { status: l.status, statusCode: l.last_status_code, at: iso(l.last_attempt_at ?? l.created_at)! } : null,
        };
      }),
      events: WEBHOOK_EVENTS.map((type) => ({ type, label: WEBHOOK_EVENT_LABELS[type] })),
      laterEvents: [...WEBHOOK_LATER_EVENTS],
    };
  }

  private async item(actor: Actor, id: string): Promise<WebhookEndpointItem> {
    const found = (await this.list(actor)).endpoints.find((e) => e.id === id);
    if (!found) throw AppError.notFound('Webhook endpoint');
    return found;
  }

  /** Adds an endpoint with a new secret, shown once. Audited as webhook.create. */
  async create(actor: Actor, input: CreateWebhookInput, meta: RequestMeta): Promise<WebhookWithSecret> {
    await this.checkUrl(input.url);
    const id = newId();
    const secret = generateWebhookSecret();
    const events = [...new Set(input.events)].sort();
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .insertInto('webhook_subscriptions')
        .values({ id, tenant_id: actor.tenantId, name: input.name, target_url: input.url, secret_encrypted: encryptWebhookSecret(secret, this.key), event_types: JSON.stringify(events), created_by: actor.userId })
        .execute();
      await ctx.audit({ action: 'webhook.create', resourceType: 'webhook', resourceId: id, details: { name: input.name, url: input.url, events } });
    });
    return { endpoint: await this.item(actor, id), secret };
  }

  private async locked(ctx: UowContext, actor: Actor, id: string) {
    const sub = await ctx.tx
      .selectFrom('webhook_subscriptions')
      .select(['id', 'name', 'target_url', 'event_types', 'is_active'])
      .where('id', '=', id)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!sub) throw AppError.notFound('Webhook endpoint');
    return sub;
  }

  /**
   * Changes the name, address or events, or turns the endpoint on or off. Turning it on again clears the
   * failure count. Audited as webhook.update with before and after.
   */
  async update(actor: Actor, id: string, input: UpdateWebhookInput, meta: RequestMeta): Promise<WebhookEndpointItem> {
    if (input.url !== undefined) await this.checkUrl(input.url);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const sub = await this.locked(ctx, actor, id);
      const changes: Record<string, { before: unknown; after: unknown }> = {};
      const set: Updateable<WebhookSubscriptionsTable> = {};
      if (input.name !== undefined && input.name !== sub.name) {
        changes.name = { before: sub.name, after: input.name };
        set.name = input.name;
      }
      if (input.url !== undefined && input.url !== sub.target_url) {
        changes.url = { before: sub.target_url, after: input.url };
        set.target_url = input.url;
      }
      if (input.events !== undefined) {
        const events = [...new Set(input.events)].sort();
        const before = [...(Array.isArray(sub.event_types) ? sub.event_types : [])].sort();
        if (JSON.stringify(events) !== JSON.stringify(before)) {
          changes.events = { before, after: events };
          set.event_types = JSON.stringify(events);
        }
      }
      if (input.active !== undefined && input.active !== Boolean(sub.is_active)) {
        changes.active = { before: Boolean(sub.is_active), after: input.active };
        set.is_active = input.active ? 1 : 0;
        Object.assign(set, input.active ? { consecutive_failures: 0, disabled_at: null, disabled_reason: null } : { disabled_at: clock.now(), disabled_reason: null });
      }
      if (Object.keys(set).length > 0) await ctx.tx.updateTable('webhook_subscriptions').set(set).where('id', '=', id).execute();
      await ctx.audit({ action: 'webhook.update', resourceType: 'webhook', resourceId: id, details: { name: sub.name, changes } });
    });
    return this.item(actor, id);
  }

  /** Replaces the signing secret; the old one stops working at once. Audited as webhook.rotate_secret. */
  async rotateSecret(actor: Actor, id: string, meta: RequestMeta): Promise<WebhookWithSecret> {
    const secret = generateWebhookSecret();
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const sub = await this.locked(ctx, actor, id);
      await ctx.tx.updateTable('webhook_subscriptions').set({ secret_encrypted: encryptWebhookSecret(secret, this.key) }).where('id', '=', id).execute();
      await ctx.audit({ action: 'webhook.rotate_secret', resourceType: 'webhook', resourceId: id, details: { name: sub.name } });
    });
    return { endpoint: await this.item(actor, id), secret };
  }

  /** Removes the endpoint; waiting deliveries are not sent. Audited as webhook.delete. */
  async remove(actor: Actor, id: string, meta: RequestMeta): Promise<void> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const sub = await this.locked(ctx, actor, id);
      await ctx.tx.updateTable('webhook_subscriptions').set({ deleted_at: clock.now(), is_active: 0 }).where('id', '=', id).execute();
      await ctx.tx
        .updateTable('webhook_deliveries')
        .set({ status: 'FAILED', last_error: 'The endpoint was deleted.', next_retry_at: null })
        .where('subscription_id', '=', id)
        .where('status', 'in', ['PENDING', 'RETRYING'])
        .execute();
      await ctx.audit({ action: 'webhook.delete', resourceType: 'webhook', resourceId: id, details: { name: sub.name, url: sub.target_url } });
    });
  }

  /** Sends a signed test event now and reports what the receiver answered. Audited as webhook.test. */
  async test(actor: Actor, id: string, meta: RequestMeta): Promise<SendOutcome & { deliveryId: number }> {
    await this.item(actor, id);
    const outcome = await this.dispatcher.sendTest(actor.tenantId, id);
    await this.uow.run(toUowActor(actor), meta, (ctx) =>
      ctx.audit({ action: 'webhook.test', resourceType: 'webhook', resourceId: id, details: { ok: outcome.ok, statusCode: outcome.statusCode, error: outcome.error } }),
    );
    return outcome;
  }

  /** The last 50 deliveries of one endpoint, newest first. */
  async deliveries(actor: Actor, id: string): Promise<WebhookDeliveriesResponse> {
    await this.item(actor, id);
    const rows = await this.db
      .selectFrom('webhook_deliveries')
      .select(['id', 'event_type', 'is_test', 'status', 'attempts', 'last_status_code', 'last_error', 'response_excerpt', 'last_duration_ms', 'created_at', 'last_attempt_at', 'next_retry_at', 'delivered_at'])
      .where('subscription_id', '=', id)
      .where('tenant_id', '=', actor.tenantId)
      .orderBy('id', 'desc')
      .limit(WEBHOOK_RECENT_DELIVERIES)
      .execute();
    return {
      deliveries: rows.map((r) => ({
        id: Number(r.id),
        eventType: r.event_type,
        isTest: Boolean(r.is_test),
        status: r.status,
        attempts: r.attempts,
        statusCode: r.last_status_code,
        error: r.last_error,
        responseExcerpt: r.response_excerpt,
        durationMs: r.last_duration_ms,
        createdAt: iso(r.created_at)!,
        lastAttemptAt: iso(r.last_attempt_at),
        nextRetryAt: r.status === 'RETRYING' || r.status === 'PENDING' ? iso(r.next_retry_at) : null,
        deliveredAt: iso(r.delivered_at),
      })),
    };
  }
}
