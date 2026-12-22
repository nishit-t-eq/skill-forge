import { sql } from 'kysely';
import { loadConfigForTools } from '../config/tool-config';
import { createDatabase } from '../db/database';
import { LocalDiskStorage } from '../modules/content/storage/local-disk.storage';
import { seedIntegrityDemo } from './demo-integrity';
import { DEMO_DOMAIN, seedDemo } from './demo-seed';
import { seedWrittenDemo } from './demo-written';

/** `pnpm seed:demo [--reset]` — loads demo data. `--reset` wipes all data first. Refused in production. */
async function main() {
  const { DATABASE_URL, NODE_ENV, FILE_STORAGE_DIR, CERT_SIGNING_SECRET, APP_BASE_URL } = loadConfigForTools();
  const reset = process.argv.includes('--reset');
  const db = createDatabase(DATABASE_URL, 2);
  try {
    // Demo data uses made-up people and test answers; it never belongs on a production server.
    if (NODE_ENV === 'production') throw new Error('seed:demo is not allowed when NODE_ENV=production');
    if (reset) {
      const tables = await sql<{ name: string }>`
        SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'`.execute(db);
      await db.connection().execute(async (conn) => {
        await sql`SET FOREIGN_KEY_CHECKS = 0`.execute(conn);
        for (const t of tables.rows) await sql`TRUNCATE TABLE ${sql.table(t.name)}`.execute(conn);
        await sql`SET FOREIGN_KEY_CHECKS = 1`.execute(conn);
      });
    }
    const existing = await db.selectFrom('tenants').select('id').where('primary_domain', '=', DEMO_DOMAIN).executeTakeFirst();
    if (existing) {
      console.log(JSON.stringify({ msg: 'demo tenant already present; use --reset to reload', tenantId: existing.id }));
      return;
    }
    const seeded = await seedDemo(db, { storage: new LocalDiskStorage(FILE_STORAGE_DIR), certSigningSecret: CERT_SIGNING_SECRET, appBaseUrl: APP_BASE_URL });
    await seedIntegrityDemo(db, seeded, { certSigningSecret: CERT_SIGNING_SECRET, appBaseUrl: APP_BASE_URL });
    await seedWrittenDemo(db, seeded);
    const { tenantId } = seeded;
    console.log(JSON.stringify({ msg: 'demo data loaded', tenantId, domain: DEMO_DOMAIN }));
  } finally {
    await db.destroy();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
