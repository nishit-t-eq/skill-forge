import { createApp } from './app';
import { loadConfig } from './config/config';

async function bootstrap() {
  const config = loadConfig();
  const app = await createApp(config);
  await app.listen(config.PORT, config.HOST);
  console.log(JSON.stringify({ level: 'info', msg: 'SkillForge API listening', port: config.PORT, env: config.NODE_ENV, ...(config.SKILLFORGE_FIXED_NOW ? { fixedNow: config.SKILLFORGE_FIXED_NOW } : {}) }));
}

bootstrap().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
