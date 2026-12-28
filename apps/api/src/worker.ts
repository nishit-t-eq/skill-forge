import 'reflect-metadata';
import pino from 'pino';
import { applyClockSetting, loadConfig } from './config/config';
import { createDatabase } from './db/database';
import { purgeDeletedFiles } from './modules/content/storage/asset-purge';
import { LocalDiskStorage } from './modules/content/storage/local-disk.storage';
import { CertificateIssuer } from './modules/certificates/certificate-issuer';
import { autoSubmitter } from './modules/learning/attempt.service';
import { EmailNotifier } from './modules/notifications/email-notifier';
import { shortMailError } from './modules/notifications/mail-transport';
import { WebhookDispatcher } from './modules/integrations/webhook-dispatcher';
import { failStalePurges, runNextPurge } from './modules/retention/purge-runner';
import { relayBatch, type EventHandler } from './worker/outbox-relay';
import { UnitOfWork } from './common/unit-of-work';
import { directorySettings } from './modules/directory/directory-settings';
import { DirectorySync } from './modules/directory/directory-sync';
import { directorySourceFromConfig } from './modules/directory/directory-sync.service';
import { withNamedLock } from './worker/named-lock';
import { createRedis } from './common/redis';
import { RefreshStore } from './modules/iam/refresh-store';
import { HolidayService } from './modules/calendar/holiday.service';
import { WorkPatternService } from './modules/calendar/work-pattern.service';
import { ScopeService } from './modules/iam/scope.service';
import { TrackerClient } from './modules/integrations/tracker/tracker-client';
import { RedisRunLock, TrackerScheduler } from './modules/integrations/tracker/tracker-scheduler';
import { trackerSettings } from './modules/integrations/tracker/tracker-settings';
import { TrackerSync } from './modules/integrations/tracker/tracker-sync';

const TEMP_SWEEP_EVERY_MS = 60 * 60 * 1000;
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const AUTO_SUBMIT_EVERY_MS = 60 * 1000;
const PURGE_EVERY_MS = 6 * 60 * 60 * 1000;
const MAIL_SEND_EVERY_MS = 15 * 1000;
const DUE_DATE_CHECK_EVERY_MS = 60 * 60 * 1000;
const RETENTION_CHECK_EVERY_MS = 30 * 1000;
const WEBHOOK_SEND_EVERY_MS = 5 * 1000;
const DIRECTORY_CHECK_EVERY_MS = 10 * 60 * 1000;
const TRACKER_TICK_EVERY_MS = 60 * 1000;

/**
 * Background worker process: outbox relay, the hourly sweep of abandoned upload files (ADR-011),
 * every six hours the purge of files deleted more than STORAGE_PURGE_AFTER_DAYS ago (ADR-011 addendum)
 * every minute, submitting test attempts whose time is up (ADR-013) and email notifications (ADR-021):
 * events become queued emails, the due-date check runs hourly and queued emails go out every 15 seconds;
 * every 30 seconds, a retention purge a Super Admin confirmed is run (ADR-022), one at a time; webhooks
 * (ADR-023): events become deliveries and due deliveries are sent every 5 seconds; every 10 minutes, whether
 * the nightly Google Directory sync is due (ADR-027, only when it is turned on); every minute, whether a
 * resource tracker sync run is due (ADR-033, only when TRACKER_SYNC=on; one run at a time via a Redis lock).
 */
async function main() {
  const config = loadConfig();
  applyClockSetting(config);
  const log = pino({ level: config.LOG_LEVEL, base: { process: 'worker' } });
  // The relay holds one connection for its transaction while handlers use others.
  const db = createDatabase(config.DATABASE_URL, 4);
  const email = EmailNotifier.fromConfig(db, config);
  const secrets = [config.SMTP_PASSWORD, config.SMTP_USER];
  // Never log the user name or password.
  log.info(
    email.enabled
      ? { email: 'on', host: config.SMTP_HOST, port: config.SMTP_PORT, secure: config.SMTP_SECURE, maxPerMinute: config.MAIL_MAX_PER_MINUTE }
      : { email: 'off' },
    email.enabled ? 'email notifications on' : 'email notifications off (SMTP_HOST is empty); emails are recorded as skipped',
  );
  const webhooks = WebhookDispatcher.fromConfig(db, config);
  const handlers: EventHandler[] = [
    async (e) => log.info({ eventId: e.id, type: e.event_type, aggregate: e.aggregate_id }, 'domain event'),
    email.handleEvent,
    webhooks.handleEvent,
  ];
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const storage = new LocalDiskStorage(config.FILE_STORAGE_DIR);
  const sweepTemp = async () => {
    try {
      const removed = await storage.cleanTemp(TEMP_MAX_AGE_MS);
      if (removed > 0) log.info({ removed }, 'removed abandoned upload files');
    } catch (err) {
      log.error({ err }, 'upload temp sweep failed');
    }
  };
  void sweepTemp();
  const sweepTimer = setInterval(() => void sweepTemp(), TEMP_SWEEP_EVERY_MS);
  sweepTimer.unref();
  const purge = async () => {
    try {
      const r = await purgeDeletedFiles(db, storage, {
        afterDays: config.STORAGE_PURGE_AFTER_DAYS,
        onError: (err, assetId) => log.error({ err, assetId }, 'could not purge a deleted file'),
      });
      if (r.purged > 0 || r.failed > 0) {
        log.info({ ...r, afterDays: config.STORAGE_PURGE_AFTER_DAYS }, 'purged files of deleted assets');
      }
    } catch (err) {
      log.error({ err }, 'deleted file purge failed');
    }
  };
  void purge();
  const purgeTimer = setInterval(() => void purge(), PURGE_EVERY_MS);
  purgeTimer.unref();
  const attempts = autoSubmitter(db, CertificateIssuer.fromConfig(config));
  const submitExpired = async () => {
    try {
      const n = await attempts.submitExpired();
      if (n > 0) log.info({ submitted: n }, 'submitted attempts whose time was up');
    } catch (err) {
      log.error({ err }, 'auto-submit failed');
    }
  };
  const submitTimer = setInterval(() => void submitExpired(), AUTO_SUBMIT_EVERY_MS);
  submitTimer.unref();
  const checkDueDates = async () => {
    try {
      const r = await email.queueDueDateReminders();
      if (r.dueSoon > 0 || r.overdue > 0) log.info(r, 'queued due-date emails');
    } catch (err) {
      log.error({ err: shortMailError(err, secrets) }, 'due-date email check failed');
    }
  };
  void checkDueDates();
  const dueTimer = setInterval(() => void checkDueDates(), DUE_DATE_CHECK_EVERY_MS);
  dueTimer.unref();
  let sending = false;
  const sendEmails = async () => {
    if (sending) return;
    sending = true;
    try {
      const n = await email.sendDue();
      if (n > 0) log.info({ tried: n }, 'tried to send queued emails');
    } catch (err) {
      log.error({ err: shortMailError(err, secrets) }, 'sending emails failed');
    } finally {
      sending = false;
    }
  };
  const mailTimer = setInterval(() => void sendEmails(), MAIL_SEND_EVERY_MS);
  mailTimer.unref();
  let purging = false;
  const runPurges = async () => {
    if (purging || stopping) return;
    purging = true;
    try {
      const stale = await failStalePurges(db);
      if (stale > 0) log.warn({ stale }, 'marked purges whose worker stopped as failed');
      const r = await runNextPurge(db, { filesRoot: config.FILE_STORAGE_DIR, shouldStop: () => stopping });
      if (r) log.info({ jobId: r.jobId, status: r.status, deletedRows: r.deletedRows, skippedAttempts: r.skippedAttempts, archive: r.archive?.fileName ?? null, error: r.error }, 'retention purge finished');
    } catch (err) {
      log.error({ err }, 'retention purge check failed');
    } finally {
      purging = false;
    }
  };
  const retentionTimer = setInterval(() => void runPurges(), RETENTION_CHECK_EVERY_MS);
  retentionTimer.unref();
  let delivering = false;
  const sendWebhooks = async () => {
    if (delivering || stopping) return;
    delivering = true;
    try {
      const n = await webhooks.sendDue();
      if (n > 0) log.info({ tried: n }, 'tried to send webhooks');
    } catch (err) {
      log.error({ err }, 'sending webhooks failed');
    } finally {
      delivering = false;
    }
  };
  const webhookTimer = setInterval(() => void sendWebhooks(), WEBHOOK_SEND_EVERY_MS);
  webhookTimer.unref();
  const dirSettings = directorySettings(config);
  log.info(
    { directorySync: dirSettings.state, autoApply: dirSettings.autoApply, offboardMissing: dirSettings.offboardMissing, hourUtc: dirSettings.nightlyHourUtc },
    dirSettings.state === 'on' ? 'Google Directory sync on' : dirSettings.state === 'off' ? 'Google Directory sync off' : `Google Directory sync not set up: ${dirSettings.problems.join(' ')}`,
  );
  // Leavers offboarded by the sync are signed out everywhere (ADR-030): refresh tokens and, through the
  // `authrev:` marker, access tokens already issued. Redis is only opened when the sync is on. If Redis cannot
  // be reached the offboarding still stands (it is committed) and is logged: session renewal refuses anyone
  // not active, so the person is out when their access token ends (at most ACCESS_TOKEN_TTL_SECONDS).
  const sessionRedis = dirSettings.state === 'on' ? createRedis(config.REDIS_URL, config.REDIS_KEY_PREFIX) : null;
  const sessions = sessionRedis ? new RefreshStore(sessionRedis, config) : null;
  const directory = new DirectorySync(db, new UnitOfWork(db), dirSettings, directorySourceFromConfig(config), async (userId) => {
    try {
      await sessions?.revokeAllForUser(userId);
    } catch (err) {
      log.warn({ userId, error: err instanceof Error ? err.message : String(err) }, 'directory sync: could not end the sessions of a leaver (Redis unavailable); their access token ends on its own');
    }
  });
  let syncing = false;
  const syncDirectory = async () => {
    if (syncing || stopping || dirSettings.state !== 'on') return;
    syncing = true;
    try {
      // One worker at a time, when more than one runs.
      const results = await withNamedLock(db, 'sf_directory_sync', () => directory.nightly());
      for (const r of results ?? []) {
        if (r.error) log.error({ tenantId: r.tenantId, error: r.error }, 'nightly Google Directory sync failed');
        else log.info({ tenantId: r.tenantId, runId: r.runId, applied: r.applied }, r.applied ? 'nightly Google Directory sync applied' : 'nightly Google Directory sync preview ready');
      }
    } catch (err) {
      log.error({ err }, 'Google Directory sync check failed');
    } finally {
      syncing = false;
    }
  };
  void syncDirectory();
  const directoryTimer = setInterval(() => void syncDirectory(), DIRECTORY_CHECK_EVERY_MS);
  directoryTimer.unref();

  // Resource tracker sync (ADR-033). Logs counts and plain messages only, never tracker data or the key.
  const tracker = trackerSettings(config);
  log.info(
    { trackerSync: tracker.sync, trackerSignIn: tracker.signIn },
    tracker.sync === 'on' ? 'resource tracker sync on' : tracker.sync === 'off' ? 'resource tracker sync off' : `resource tracker sync not set up: ${tracker.problems.join(' ')}`,
  );
  const trackerRedis = tracker.sync === 'on' ? createRedis(config.REDIS_URL, config.REDIS_KEY_PREFIX) : null;
  let trackerTimer: NodeJS.Timeout | null = null;
  let trackerBusy = false;
  if (trackerRedis) {
    const trackerUow = new UnitOfWork(db);
    const patterns = new WorkPatternService(db, trackerUow, new ScopeService(db), new HolidayService(db, trackerUow, config));
    const trackerSessions = new RefreshStore(trackerRedis, config);
    // Errors ending sessions go back to the run, which keeps the person unmarked and tries again next time
    // (security review H2); it lists them as SESSIONS_NOT_ENDED.
    const trackerSync = new TrackerSync(db, trackerUow, tracker, TrackerClient.fromSettings(tracker), patterns, (userId) => trackerSessions.revokeAllForUser(userId));
    trackerSync.onUnexpected = (err) => log.error({ error: err instanceof Error ? err.message : String(err) }, 'tracker sync: unexpected error');
    const scheduler = new TrackerScheduler(
      db,
      trackerSync,
      new RedisRunLock(trackerRedis, (err) => log.error({ error: err instanceof Error ? err.message : String(err) }, 'tracker sync: run crashed')),
    );
    const tickTracker = async () => {
      if (trackerBusy) return;
      trackerBusy = true;
      try {
        for (const r of await scheduler.tick()) {
          if (!r.outcome) continue;
          const o = r.outcome;
          const line = { tenantId: r.tenantId, kind: r.ran, runId: o.runId, status: o.status, counts: o.counts };
          if (o.counts.sessionsNotEnded) log.warn(line, 'tracker sync: some leavers\' sessions could not be ended (Redis); tried again next run');
          if (o.status === 'SUCCEEDED') log.info(line, 'tracker sync run done');
          else log.warn({ ...line, error: o.error }, 'tracker sync run did not apply');
        }
      } catch (err) {
        log.error({ error: err instanceof Error ? err.message : String(err) }, 'tracker sync check failed');
      } finally {
        trackerBusy = false;
      }
    };
    void tickTracker();
    trackerTimer = setInterval(() => void tickTracker(), TRACKER_TICK_EVERY_MS);
    trackerTimer.unref();
  }

  log.info('worker started');
  while (!stopping) {
    try {
      const n = await relayBatch(db, handlers);
      if (n === 0) await new Promise((r) => setTimeout(r, 2000));
    } catch (err) {
      log.error({ err }, 'relay failed');
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  clearInterval(sweepTimer);
  clearInterval(purgeTimer);
  clearInterval(submitTimer);
  clearInterval(dueTimer);
  clearInterval(mailTimer);
  clearInterval(retentionTimer);
  clearInterval(webhookTimer);
  clearInterval(directoryTimer);
  if (trackerTimer) clearInterval(trackerTimer);
  while (purging || delivering || syncing || trackerBusy) await new Promise((r) => setTimeout(r, 200));
  email.transport?.close?.();
  sessionRedis?.disconnect();
  trackerRedis?.disconnect();
  await db.destroy();
  log.info('worker stopped');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
