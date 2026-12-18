import 'reflect-metadata';
import pino from 'pino';
import { loadConfig } from './config/config';
import { createDatabase } from './db/database';
import { purgeDeletedFiles } from './modules/content/storage/asset-purge';
import { LocalDiskStorage } from './modules/content/storage/local-disk.storage';
import { CertificateIssuer } from './modules/certificates/certificate-issuer';
import { autoSubmitter } from './modules/learning/attempt.service';
import { relayBatch, type EventHandler } from './worker/outbox-relay';

const TEMP_SWEEP_EVERY_MS = 60 * 60 * 1000;
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const AUTO_SUBMIT_EVERY_MS = 60 * 1000;
const PURGE_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * Background worker process: outbox relay, the hourly sweep of abandoned upload files (ADR-011),
 * every six hours the purge of files deleted more than STORAGE_PURGE_AFTER_DAYS ago (ADR-011 addendum)
 * and, every minute, submitting test attempts whose time is up (ADR-013).
 */
async function main() {
  const config = loadConfig();
  const log = pino({ level: config.LOG_LEVEL, base: { process: 'worker' } });
  const db = createDatabase(config.DATABASE_URL, 2);
  const handlers: EventHandler[] = [
    async (e) => log.info({ eventId: e.id, type: e.event_type, aggregate: e.aggregate_id }, 'domain event'),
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
  await db.destroy();
  log.info('worker stopped');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
