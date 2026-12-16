import 'reflect-metadata';
import pino from 'pino';
import { loadConfig } from './config/config';
import { createDatabase } from './db/database';
import { relayBatch, type EventHandler } from './worker/outbox-relay';

/** Background worker process: outbox relay now; webhooks, rollups and exports plug in later. */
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
  await db.destroy();
  log.info('worker stopped');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
