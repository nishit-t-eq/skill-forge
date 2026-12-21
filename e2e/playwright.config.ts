import { defineConfig, devices } from '@playwright/test';
import { API_URL, apiEnv, WEB_PORT, WEB_URL } from './env';

const CI = Boolean(process.env.CI);
// Optional: a Chromium that is already on the machine, for when the matching browser cannot be downloaded.
const executablePath = process.env.E2E_CHROMIUM_PATH || undefined;

/**
 * Browser tests (spec 17.4). `pnpm e2e` from the repository root builds the apps and runs these against
 * the built API (fresh demo data in its own database) and a production build of the web app served by
 * `vite preview`, which sends `/api` to that API like nginx does in production.
 */
export default defineConfig({
  testDir: './tests',
  // Tests sign in as different demo people and change only their own records, so files can run side by side.
  fullyParallel: false,
  workers: 2,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: WEB_URL,
    // Traces only when a failed test is tried again (CI), never by default.
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    viewport: { width: 1360, height: 900 },
    timezoneId: 'UTC',
    locale: 'en-US',
    launchOptions: executablePath ? { executablePath } : {},
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1360, height: 900 } } }],
  webServer: [
    {
      name: 'api',
      command: 'bash scripts/start-api.sh',
      url: `${API_URL}/health`,
      env: apiEnv(),
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      name: 'web',
      command: `pnpm --filter @skillforge/web exec vite preview --port ${WEB_PORT} --strictPort`,
      url: WEB_URL,
      env: { API_PROXY_TARGET: API_URL },
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
