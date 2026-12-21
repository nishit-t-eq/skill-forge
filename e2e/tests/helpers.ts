import AxeBuilder from '@axe-core/playwright';
import { expect, type APIRequestContext, type Page } from '@playwright/test';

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
