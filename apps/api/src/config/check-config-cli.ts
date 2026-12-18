import { loadConfig } from './config';

/**
 * `node dist/config/check-config-cli.js` checks the settings the API and worker need, without starting
 * them. The update script runs it before switching releases, so a missing or wrong setting stops the
 * update while the running release keeps working.
 */
try {
  loadConfig();
  console.log('Settings are valid.');
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
