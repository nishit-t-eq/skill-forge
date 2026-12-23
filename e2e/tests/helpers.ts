import AxeBuilder from '@axe-core/playwright';
import { test as base, expect, type APIRequestContext, type Page } from '@playwright/test';
import { FIXED_NOW } from '../env';

/**
 * Playwright's `test`, with every page's clock pinned to the same moment as the API's (FIXED_NOW), so
 * "today" on the page matches "today" on the server. Timers keep running. Use this `test` in every spec.
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    await page.clock.setFixedTime(new Date(FIXED_NOW));
    await use(page);
  },
});
export { expect };

/** Demo accounts are `<who>@skillforge.test` (README "Local development"). */
export const email = (who: string) => `${who}@skillforge.test`;

/** The demo week (Dec 14–18, 2026) on the Weekly Matrix. */
export const DEMO_WEEK = '/matrix?week=2026-12-14';

/** Signs in with the development login on the sign-in page and waits for the first page after it. */
export async function signIn(page: Page, who: string): Promise<void> {
  await page.goto('/login');
  await page.getByRole('textbox', { name: 'Email address', exact: true }).fill(email(who));
  await page.getByRole('textbox', { name: 'Email address', exact: true }).press('Enter');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
}

/** An access token for API calls made by a test itself (not through the page). */
export async function apiToken(request: APIRequestContext, who: string): Promise<string> {
  const res = await request.post('/api/v1/auth/dev-login', { data: { email: email(who) } });
  expect(res.ok(), await res.text()).toBe(true);
  const body = (await res.json()) as { accessToken: string };
  return body.accessToken;
}

/**
 * Fails on serious or critical accessibility problems on the page as it is now. `knownIssues` names rules
 * left out of this one check because of a known, listed problem (see the README "Tests" section).
 */
export async function expectNoSeriousA11yViolations(page: Page, knownIssues: string[] = []): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).disableRules(knownIssues).analyze();
  const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const summary = serious.map(
    (v) => `${v.impact} ${v.id}: ${v.help}\n${v.nodes.map((n) => `  ${n.target.join(' ')}\n    ${(n.failureSummary ?? '').replace(/\n/g, ' ')}`).join('\n')}`,
  );
  expect(summary, summary.join('\n')).toEqual([]);
}

/** Waits until no loading placeholder is left on the page. */
export async function settled(page: Page): Promise<void> {
  await expect(page.locator('[aria-label^="Loading"], [aria-label="Checking the certificate"]')).toHaveCount(0);
}

/**
 * Checks the page as it is (light theme), then again in the dark theme, then switches back to light so a
 * test can check several pages in a row.
 */
export async function expectAccessibleInBothThemes(page: Page): Promise<void> {
  await settled(page);
  // Colour transitions would let axe read a colour half way between the two themes.
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
  await expectNoSeriousA11yViolations(page);

  const toggle = page.getByRole('switch', { name: 'Dark theme' });
  // With a dialog open the switch is covered; set the theme directly, as the switch does.
  const dialogOpen = (await page.getByRole('dialog').count()) + (await page.getByRole('alertdialog').count()) > 0;
  const hasToggle = !dialogOpen && (await toggle.count()) > 0;
  if (hasToggle) {
    await toggle.click();
  } else {
    // Pages outside the app shell (sign-in, certificate check) have no switch; set the theme as a returning visitor would have it.
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expectNoSeriousA11yViolations(page);

  if (hasToggle) await toggle.click();
  else await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
}
