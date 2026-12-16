import { loadConfigForTools } from '../config/tool-config';
import { runMigrations } from './migrate';

async function main() {
  const { DATABASE_URL } = loadConfigForTools();
  const result = await runMigrations(DATABASE_URL);
  console.log(JSON.stringify({ msg: 'migrations complete', ...result }));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
