import type { Page } from '@playwright/test';
import { DEMO_WEEK, expect, expectNoSeriousA11yViolations, signIn, test } from './helpers';

/**
 * Automated accessibility check (axe, WCAG 2.1 A and AA rules, colour contrast included): no serious or
 * critical problems on every main page, in the light theme and then in the dark theme.
 */

/** Waits until no loading placeholder is left on the page. */
async function settled(page: Page): Promise<void> {
  await expect(page.locator('[aria-label^="Loading"], [aria-label="Checking the certificate"]')).toHaveCount(0);
}

/** Checks the page as it is (light theme), then again in the dark theme. */
async function expectAccessibleInBothThemes(page: Page): Promise<void> {
  await settled(page);
  // Colour transitions would let axe read a colour half way between the two themes.
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
  await expectNoSeriousA11yViolations(page);

  const toggle = page.getByRole('switch', { name: 'Dark theme' });
  if (await toggle.count()) {
    await toggle.click();
  } else {
    // Pages outside the app shell (sign-in, certificate check) have no switch; set the theme as a returning visitor would have it.
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expectNoSeriousA11yViolations(page);
}

interface PageCase {
  name: string;
  /** Demo person to sign in as; none for public pages. */
  who?: string;
  path: string;
  /** Something that only shows once the page has its data. */
  ready: (page: Page) => Promise<void>;
}

const PAGES: PageCase[] = [
  { name: 'sign-in page', path: '/login', ready: (p) => expect(p.getByRole('heading', { name: 'Development login' })).toBeVisible() },
  { name: 'Weekly Matrix', who: 'manager.eng', path: DEMO_WEEK, ready: (p) => expect(p.getByRole('rowheader', { name: /OMAR FARUK/ })).toBeVisible() },
  {
    name: 'My Learning',
    who: 'kiran',
    path: '/my-learning',
    ready: (p) => expect(p.getByRole('region', { name: 'My certificates' }).locator('a[href^="/verify/"]').first()).toBeVisible(),
  },
  {
    name: 'Content Studio course list',
    who: 'lnd',
    path: '/content/courses',
    ready: (p) => expect(p.getByRole('link', { name: 'Security Awareness' }).first()).toBeVisible(),
  },
  { name: 'Content Studio question bank', who: 'lnd', path: '/content/questions', ready: (p) => expect(p.getByRole('table')).toBeVisible() },
  { name: 'Content Studio asset library', who: 'lnd', path: '/content/assets', ready: (p) => expect(p.getByRole('table')).toBeVisible() },
  { name: 'Content Studio bundles', who: 'lnd', path: '/content/bundles', ready: (p) => expect(p.getByRole('table')).toBeVisible() },
  {
    name: 'Content Studio archived and deleted',
    who: 'lnd',
    path: '/content/deleted',
    ready: (p) => expect(p.getByRole('heading', { level: 2 }).first()).toBeVisible(),
  },
  { name: 'Reports', who: 'lnd', path: '/reports', ready: (p) => expect(p.getByRole('tabpanel').getByRole('table')).toBeVisible() },
  { name: 'Certificates', who: 'admin', path: '/certificates', ready: (p) => expect(p.getByRole('table')).toBeVisible() },
  { name: 'Public Holidays', who: 'admin', path: '/holidays', ready: (p) => expect(p.getByRole('heading', { name: /Holidays in/ })).toBeVisible() },
  { name: 'Users and Roles', who: 'admin', path: '/users', ready: (p) => expect(p.getByRole('table')).toBeVisible() },
  { name: 'Audit Log', who: 'auditor', path: '/audit', ready: (p) => expect(p.getByRole('table')).toBeVisible() },
  {
    name: 'Integrations and data retention',
    who: 'admin',
    path: '/integrations',
    ready: (p) => expect(p.getByRole('heading', { name: 'Data retention' })).toBeVisible(),
  },
  { name: 'page still to come', who: 'admin', path: '/review', ready: (p) => expect(p.getByRole('heading', { level: 1 }).first()).toBeVisible() },
];

test.describe('Accessibility, light and dark theme', () => {
  for (const c of PAGES) {
    test(c.name, async ({ page }) => {
      if (c.who) await signIn(page, c.who);
      await page.goto(c.path);
      await c.ready(page);
      await expectAccessibleInBothThemes(page);
    });
  }

  test('course editor', async ({ page }) => {
    await signIn(page, 'lnd');
    await page.goto('/content/courses');
    await page.getByRole('link', { name: 'Security Awareness' }).first().click();
    await expect(page.getByRole('tablist', { name: 'Course editor' })).toBeVisible();
    await expectAccessibleInBothThemes(page);
  });

  test('course page in My Learning', async ({ page }) => {
    await signIn(page, 'nina');
    await page.goto('/my-learning');
    // Nina's Security Awareness course (another test may give her a second course meanwhile).
    await page.getByRole('main').getByRole('link', { name: /Security Awareness/ }).first().click();
    await expect(page).toHaveURL(/\/my-learning\/[^/]+$/);
    await expect(page.getByRole('heading', { name: 'Content', exact: true, level: 2 })).toBeVisible();
    await expectAccessibleInBothThemes(page);
  });

  test('public certificate check', async ({ page }) => {
    await signIn(page, 'kiran');
    await page.goto('/my-learning');
    const href = await page.getByRole('region', { name: 'My certificates' }).locator('a[href^="/verify/"]').first().getAttribute('href');
    expect(href).toMatch(/^\/verify\//);
    await page.goto(href!);
    await expect(page.getByText('Valid certificate')).toBeVisible();
    await expectAccessibleInBothThemes(page);
  });
});
