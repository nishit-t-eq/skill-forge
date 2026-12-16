import 'reflect-metadata';
import pino from 'pino';
import { loadConfig } from './config/config';
import { createDatabase } from './db/database';
import { LocalDiskStorage } from './modules/content/storage/local-disk.storage';
import { relayBatch, type EventHandler } from './worker/outbox-relay';

const TEMP_SWEEP_EVERY_MS = 60 * 60 * 1000;
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Background worker process: outbox relay and the hourly sweep of abandoned upload files (ADR-011). */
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
  await db.destroy();
  log.info('worker stopped');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
