import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import {
  certificateStatus,
  WEBHOOK_AUTO_DISABLE_AFTER,
  WEBHOOK_EVENTS,
  WEBHOOK_RESPONSE_EXCERPT_MAX,
  WEBHOOK_TEST_EVENT,
  WEBHOOK_TIMEOUT_MS,
  webhookRetryDelayMinutes,
  webhookUrlProblem,
  type WebhookEvent,
} from '@skillforge/shared';
import { sql } from 'kysely';
import type { AppConfig } from '../../config/config';
import type { DB } from '../../db/database';
import type { DomainEvent } from '../../worker/outbox-relay';
import { blockedAddressReason, guardedLookup, isPublicAddress, parseAllowList, type TargetPolicy } from './ssrf';
import { decryptWebhookSecret, signWebhook, webhookEncryptionKey } from './webhook-secret';
import { clock } from '../../common/clock';

/** A claimed delivery is held this long by one worker before another may try it (crash safety). */
const CLAIM_LEASE_MINUTES = 2;
/** Deliveries sent at the same time by one worker. */
const PARALLEL_SENDS = 5;
/** Bytes of a response read before the connection is closed (only 500 characters are kept). */
const MAX_RESPONSE_BYTES = 4096;

export interface WebhookDispatcherOptions {
  encryptionKey: Buffer;
  policy: TargetPolicy;
  /** http://localhost allowed (development and tests). */
  allowHttpLocalhost: boolean;
  /** Whether the receiver's reply may be kept: only for public addresses (see `isPublicAddress`). */
  keepReplyFrom?: (address: string) => boolean;
}

export interface SendOutcome {
  ok: boolean;
  statusCode: number | null;
  error: string | null;
  responseExcerpt: string | null;
  durationMs: number;
}

interface ClaimedDelivery {
  id: number;
  tenant_id: string;
  subscription_id: string;
  event_type: string;
  body: string;
  is_test: number;
  attempts: number;
}

const minutesFrom = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** Keeps an error short and on one line for the delivery list. */
const shortError = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 300);

/**
 * Outbound webhooks (ADR-023). The outbox relay calls `handleEvent`, which records one delivery per
 * subscribed endpoint; `sendDue` sends them, signed, with retries (1m, 5m, 30m, 2h, 6h, then FAILED).
 * An endpoint is turned off after 50 failed tries in a row. Used by the worker, and by the API for
 * the "Send test event" button.
 */
export class WebhookDispatcher {
  constructor(
    private readonly db: DB,
    private readonly opts: WebhookDispatcherOptions,
    private readonly now: () => Date = () => clock.now(),
  ) {}

  static fromConfig(db: DB, config: AppConfig, now?: () => Date, overrides: Partial<WebhookDispatcherOptions> = {}): WebhookDispatcher {
    const allowHttpLocalhost = config.NODE_ENV !== 'production';
    return new WebhookDispatcher(
      db,
      {
        encryptionKey: webhookEncryptionKey(config.CERT_SIGNING_SECRET),
        policy: parseAllowList(config.WEBHOOK_ALLOW_PRIVATE_HOSTS, allowHttpLocalhost),
        allowHttpLocalhost,
        keepReplyFrom: isPublicAddress,
        ...overrides,
      },
      now,
    );
  }

  get policy(): TargetPolicy {
    return this.opts.policy;
  }

  get allowHttpLocalhost(): boolean {
    return this.opts.allowHttpLocalhost;
  }

  /** Outbox handler: records a delivery for each active endpoint of the company that wants this event. */
  handleEvent = async (event: DomainEvent): Promise<void> => {
    if (!(WEBHOOK_EVENTS as readonly string[]).includes(event.event_type)) return;
    const type = event.event_type as WebhookEvent;
    const subs = await this.db
      .selectFrom('webhook_subscriptions')
      .select('id')
      .where('tenant_id', '=', event.tenant_id)
      .where('is_active', '=', 1)
      .where('deleted_at', 'is', null)
      .where(sql<boolean>`JSON_CONTAINS(event_types, ${JSON.stringify(type)})`)
      .execute();
    if (subs.length === 0) return;
    const data = await this.eventData(type, event);
    if (!data) return;
    const body = JSON.stringify({ id: `evt_${event.id}`, type, createdAt: iso(event.occurred_at), data });
    await this.db
      .insertInto('webhook_deliveries')
      .ignore() // relayed again after a restart: the unique key keeps one delivery per endpoint
      .values(subs.map((s) => ({ tenant_id: event.tenant_id, subscription_id: s.id, domain_event_id: event.id, event_type: type, body, next_retry_at: this.now(), created_at: this.now() })))
      .execute();
  };

  /** What the receiver gets in `data`. Null when the record is gone (nothing is sent). */
  private async eventData(type: WebhookEvent, { tenant_id: tenantId, aggregate_id: aggregateId, payload }: DomainEvent): Promise<Record<string, unknown> | null> {
    if (type === 'user.offboarded') {
      const u = await this.db.selectFrom('users').select(['id', 'email', 'full_name']).where('id', '=', aggregateId).where('tenant_id', '=', tenantId).executeTakeFirst();
      return u ? { employee: { id: u.id, email: u.email, fullName: u.full_name } } : null;
    }
    if (type === 'attempt.submitted' || type === 'attempt.flagged') {
      const t = await this.db
        .selectFrom('attempts as t')
        .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
        .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
        .innerJoin('users as u', 'u.id', 'a.assignee_id')
        .innerJoin('courses as c', 'c.id', 'e.course_id')
        .select(['t.id', 't.attempt_number', 't.submitted_at', 'c.id as course_id', 'c.title', 'u.id as user_id', 'u.email', 'u.full_name'])
        .where('t.id', '=', aggregateId)
        .where('a.tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!t) return null;
      // The status is the one at that moment (from the event), not one decided since. Scores, answers and the
      // integrity score or reasons are never sent; a held attempt is only PENDING in attempt.submitted.
      const { status } = payload as { status?: string };
      return {
        attempt: {
          id: t.id,
          number: t.attempt_number,
          ...(type === 'attempt.submitted' ? { result: status === 'PASSED' || status === 'FAILED' ? status : 'PENDING' } : { status }),
          submittedAt: iso(t.submitted_at),
          course: { id: t.course_id, title: t.title },
          employee: { id: t.user_id, email: t.email, fullName: t.full_name },
        },
      };
    }
    if (type === 'certificate.issued') {
      const c = await this.db
        .selectFrom('certificates as c')
        .innerJoin('users as u', 'u.id', 'c.user_id')
        .innerJoin('courses as co', 'co.id', 'c.course_id')
        .select(['c.credential_uuid', 'c.issued_at', 'c.expires_at', 'c.revoked_at', 'c.verification_url', 'co.id as course_id', 'co.title', 'u.id as user_id', 'u.email', 'u.full_name'])
        .where('c.id', '=', aggregateId)
        .where('c.tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!c) return null;
      return {
        certificate: {
          number: c.credential_uuid,
          course: { id: c.course_id, title: c.title },
          employee: { id: c.user_id, email: c.email, fullName: c.full_name },
          issuedAt: iso(c.issued_at),
          expiresAt: iso(c.expires_at),
          status: certificateStatus(c.revoked_at, c.expires_at, this.now()),
          verificationUrl: c.verification_url,
        },
      };
    }
    const a = await this.db
      .selectFrom('assignments as a')
      .innerJoin('bundles as b', 'b.id', 'a.bundle_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .select(['a.id', 'a.status', 'a.reason', 'a.start_date', 'a.due_date', 'b.id as bundle_id', 'b.title as bundle_title', 'u.id as user_id', 'u.email', 'u.full_name'])
      .where('a.id', '=', aggregateId)
      .where('a.tenant_id', '=', tenantId)
      .where('a.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!a) return null;
    const courses = await this.db
      .selectFrom('enrollments as e')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .select(['c.id', 'c.title', 'e.status', 'e.progress_pct'])
      .where('e.assignment_id', '=', a.id)
      .orderBy('c.title')
      .execute();
    return {
      assignment: {
        id: a.id,
        status: a.status,
        reason: a.reason,
        startDate: a.start_date,
        dueDate: a.due_date,
        bundle: { id: a.bundle_id, title: a.bundle_title },
        employee: { id: a.user_id, email: a.email, fullName: a.full_name },
        courses: courses.map((c) => ({ id: c.id, title: c.title, status: c.status, progressPct: Number(c.progress_pct) })),
      },
    };
  }

  /** Sends deliveries that are due (at most `limit`). Returns the number tried. */
  async sendDue(limit = 20): Promise<number> {
    const now = this.now();
    const claimed = await this.db.transaction().execute(async (tx) => {
      const rows = await tx
        .selectFrom('webhook_deliveries')
        .select(['id', 'tenant_id', 'subscription_id', 'event_type', 'body', 'is_test', 'attempts'])
        .where('status', 'in', ['PENDING', 'RETRYING'])
        .where('is_test', '=', 0)
        .where('next_retry_at', '<=', now)
        .orderBy('next_retry_at')
        .orderBy('id')
        .limit(limit)
        .forUpdate()
        .skipLocked()
        .execute();
      if (rows.length > 0) {
        await tx
          .updateTable('webhook_deliveries')
          .set({ attempts: sql<number>`attempts + 1`, last_attempt_at: now, next_retry_at: minutesFrom(now, CLAIM_LEASE_MINUTES) })
          .where('id', 'in', rows.map((r) => r.id))
          .execute();
      }
      return rows.map((r): ClaimedDelivery => ({ ...r, attempts: r.attempts + 1 }));
    });
    for (let i = 0; i < claimed.length; i += PARALLEL_SENDS) {
      await Promise.all(claimed.slice(i, i + PARALLEL_SENDS).map((d) => this.deliver(d)));
    }
    return claimed.length;
  }

  /**
   * Sends a test event to one endpoint now, once (no retries), and records it with the deliveries.
   * Test sends do not count towards turning the endpoint off.
   */
  async sendTest(tenantId: string, subscriptionId: string): Promise<SendOutcome & { deliveryId: number }> {
    const sub = await this.db.selectFrom('webhook_subscriptions').select(['id', 'name']).where('id', '=', subscriptionId).where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
    const now = this.now();
    const body = JSON.stringify({
      id: `evt_test_${now.getTime()}`,
      type: WEBHOOK_TEST_EVENT,
      createdAt: now.toISOString(),
      data: { message: 'This is a test event from SkillForge. No action is needed.', endpoint: { id: sub.id, name: sub.name } },
    });
    const inserted = await this.db
      .insertInto('webhook_deliveries')
      .values({ tenant_id: tenantId, subscription_id: sub.id, domain_event_id: null, event_type: WEBHOOK_TEST_EVENT, body, is_test: 1, attempts: 1, last_attempt_at: now, next_retry_at: null, created_at: now })
      .executeTakeFirstOrThrow();
    const id = Number(inserted.insertId);
    const outcome = await this.deliver({ id, tenant_id: tenantId, subscription_id: sub.id, event_type: WEBHOOK_TEST_EVENT, body, is_test: 1, attempts: 1 });
    return { ...outcome, deliveryId: id };
  }

  private async deliver(d: ClaimedDelivery): Promise<SendOutcome> {
    const sub = await this.db
      .selectFrom('webhook_subscriptions')
      .select(['id', 'tenant_id', 'name', 'target_url', 'secret_encrypted', 'is_active', 'deleted_at', 'consecutive_failures'])
      .where('id', '=', d.subscription_id)
      .executeTakeFirst();
    let outcome: SendOutcome;
    if (!sub || sub.deleted_at || (!sub.is_active && !d.is_test)) {
      // Turned off or deleted while the delivery waited: not sent, not retried.
      outcome = { ok: false, statusCode: null, error: 'The endpoint is turned off or was deleted.', responseExcerpt: null, durationMs: 0 };
      await this.record(d, outcome, true);
      return outcome;
    }
    let secret: string;
    try {
      secret = decryptWebhookSecret(sub.secret_encrypted, this.opts.encryptionKey);
    } catch {
      outcome = { ok: false, statusCode: null, error: 'The signing secret cannot be read (CERT_SIGNING_SECRET changed?). Create a new secret for this endpoint.', responseExcerpt: null, durationMs: 0 };
      await this.record(d, outcome, true);
      return outcome;
    }
    const timestamp = Math.floor(this.now().getTime() / 1000);
    outcome = await this.post(sub.target_url, d.body, {
      'X-SkillForge-Event': d.event_type,
      'X-SkillForge-Delivery': String(d.id),
      'X-SkillForge-Signature': signWebhook(secret, d.body, timestamp),
    });
    await this.record(d, outcome, false);
    if (!d.is_test) await this.countResult(sub.id, sub.tenant_id, sub.name, outcome.ok);
    return outcome;
  }

  private async record(d: ClaimedDelivery, o: SendOutcome, final: boolean): Promise<void> {
    const delay = o.ok || final || d.is_test ? null : webhookRetryDelayMinutes(d.attempts);
    await this.db
      .updateTable('webhook_deliveries')
      .set({
        status: o.ok ? 'DELIVERED' : delay === null ? 'FAILED' : 'RETRYING',
        last_status_code: o.statusCode,
        response_excerpt: o.responseExcerpt,
        last_error: o.error,
        last_duration_ms: o.durationMs,
        next_retry_at: delay === null ? null : minutesFrom(this.now(), delay),
        ...(o.ok ? { delivered_at: this.now() } : {}),
      })
      .where('id', '=', d.id)
      .execute();
  }

  /** Success resets the failure count; the 50th failure in a row turns the endpoint off (audited). */
  private async countResult(subId: string, tenantId: string, name: string, ok: boolean): Promise<void> {
    if (ok) {
      await this.db.updateTable('webhook_subscriptions').set({ consecutive_failures: 0 }).where('id', '=', subId).where('consecutive_failures', '>', 0).execute();
      return;
    }
    await this.db.transaction().execute(async (tx) => {
      await tx.updateTable('webhook_subscriptions').set({ consecutive_failures: sql<number>`consecutive_failures + 1` }).where('id', '=', subId).execute();
      const r = await tx
        .updateTable('webhook_subscriptions')
        .set({ is_active: 0, disabled_at: this.now(), disabled_reason: 'TOO_MANY_FAILURES' })
        .where('id', '=', subId)
        .where('is_active', '=', 1)
        .where('consecutive_failures', '>=', WEBHOOK_AUTO_DISABLE_AFTER)
        .executeTakeFirst();
      if (Number(r.numUpdatedRows) > 0) {
        await tx
          .insertInto('audit_logs')
          .values({
            tenant_id: tenantId,
            actor_id: null,
            actor_email: 'system',
            action: 'webhook.auto_disabled',
            resource_type: 'webhook',
            resource_id: subId,
            details: JSON.stringify({ name, consecutiveFailures: WEBHOOK_AUTO_DISABLE_AFTER }),
            created_at: this.now(),
          })
          .execute();
      }
    });
  }

  /**
   * One signed POST: 10 seconds in all, no redirects followed, at most 500 characters of the answer kept,
   * and only when the receiver is on a public address (private and allow-listed ones: status code only).
   * The address is checked again here (https, and where the host points) before anything is sent.
   */
  async post(target: string, body: string, headers: Record<string, string>): Promise<SendOutcome> {
    const started = Date.now();
    const fail = (error: string, statusCode: number | null = null, responseExcerpt: string | null = null): SendOutcome => ({
      ok: false,
      statusCode,
      error,
      responseExcerpt,
      durationMs: Date.now() - started,
    });
    const urlProblem = webhookUrlProblem(target, { allowHttpLocalhost: this.opts.allowHttpLocalhost });
    if (urlProblem) return fail(urlProblem);
    const url = new URL(target);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host)) {
      const reason = blockedAddressReason(host, host, this.opts.policy);
      if (reason) return fail(reason);
    }
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise<SendOutcome>((resolve) => {
      let settled = false;
      const done = (o: SendOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(o);
      };
      const req = send(
        url,
        {
          method: 'POST',
          lookup: guardedLookup(this.opts.policy),
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'SkillForge-Webhooks/1', ...headers },
        },
        (res: IncomingMessage) => {
          // The address actually connected to decides whether the reply may be shown.
          const keepReply = (this.opts.keepReplyFrom ?? isPublicAddress)(res.socket?.remoteAddress ?? '');
          const chunks: Buffer[] = [];
          let size = 0;
          const finish = () => {
            const excerpt = keepReply ? Buffer.concat(chunks).toString('utf8').slice(0, WEBHOOK_RESPONSE_EXCERPT_MAX) || null : null;
            const code = res.statusCode ?? null;
            if (code !== null && code >= 200 && code < 300) done({ ok: true, statusCode: code, error: null, responseExcerpt: excerpt, durationMs: Date.now() - started });
            else done(fail(`The receiver answered ${code ?? 'without a status'}${code !== null && code >= 300 && code < 400 ? ' (redirects are not followed)' : ''}`, code, excerpt));
          };
          res.on('data', (c: Buffer) => {
            if (size < MAX_RESPONSE_BYTES) chunks.push(c);
            size += c.length;
            if (size >= MAX_RESPONSE_BYTES) {
              finish();
              res.destroy();
            }
          });
          res.on('end', finish);
          res.on('error', () => finish());
        },
      );
      const timer = setTimeout(() => {
        done(fail(`No answer within ${WEBHOOK_TIMEOUT_MS / 1000} seconds`));
        req.destroy();
      }, WEBHOOK_TIMEOUT_MS);
      req.on('error', (err) => done(fail(shortError(err))));
      req.end(body);
    });
  }
}
