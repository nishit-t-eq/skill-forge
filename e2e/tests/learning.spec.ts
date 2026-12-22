import type { Page } from '@playwright/test';
import { SECURITY_QUESTIONS } from '../../apps/api/src/seed/demo-tests';
import { FIXED_NOW } from '../env';
import { expect, signIn, test } from './helpers';

/** The right options for each Security Awareness question, read from the demo data. */
const RIGHT_ANSWERS = new Map(SECURITY_QUESTIONS.map((q) => [q.prompt, q.options.filter((o) => o.isCorrect).map((o) => o.text)]));

async function openCourse(page: Page, title: string) {
  await page.goto('/my-learning');
  await page.getByRole('link', { name: title, exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}

test.describe('My Learning (spec 17.4 #4, #5 and #6)', () => {
  test('an employee passes the Security Awareness quiz and gets a certificate that checks as valid', async ({ page }) => {
    test.setTimeout(120_000);
    // The player reports what is on screen every 15 seconds and the server credits each report with the real
    // time since the last one plus 5 seconds of grace (a page counts after 5). A fake page clock sends the
    // reports without waiting; the server still decides every credit.
    await page.clock.install();
    await signIn(page, 'omar');
    await openCourse(page, 'Security Awareness');

    const start = page.getByRole('button', { name: /^(Start the test|Continue the test)$/ });
    const pageLabel = page.getByText(/^Page \d+ of \d+$/);
    await expect(pageLabel).toBeVisible();
    const total = Number((await pageLabel.innerText()).match(/of (\d+)/)?.[1] ?? 0);
    for (let n = 1; n <= total; n++) {
      await expect(pageLabel).toHaveText(`Page ${n} of ${total}`);
      // Two reports per page, once the page is drawn: the first may still carry the page before.
      for (let r = 0; r < 2; r++) {
        const reported = page.waitForResponse((res) => res.url().includes('/progress') && res.request().method() === 'POST');
        await page.clock.runFor(16_000);
        await reported;
      }
      if (n < total) await page.getByRole('button', { name: 'Next page' }).click();
    }
    await expect(start).toBeVisible();
    await start.click();

    await expect(page.getByRole('list', { name: 'Question list' })).toBeVisible();
    const questions = await page.getByRole('list', { name: 'Question list' }).getByRole('button').count();
    for (let i = 0; i < questions; i++) {
      const text = await page.locator('fieldset legend').first().innerText();
      const match = [...RIGHT_ANSWERS.entries()].find(([p]) => text.includes(p));
      expect(match, `no answer for: ${text}`).toBeTruthy();
      for (const option of match![1]) await page.getByLabel(option, { exact: true }).check();
      await expect(page.getByRole('button', { name: `Question ${i + 1}, answered` })).toBeVisible();
      if (i < questions - 1) await page.getByRole('button', { name: 'Next', exact: true }).click();
    }
    await page.getByRole('button', { name: 'Review and submit' }).first().click();
    await page.getByRole('button', { name: 'Submit answers' }).click();
    await expect(page.getByRole('heading', { name: 'You passed' })).toBeVisible();
    await expect(page.getByText('100%', { exact: true })).toBeVisible();

    await page.goto('/my-learning');
    const mine = page.getByRole('region', { name: 'My certificates' });
    await expect(mine.getByText(/Security Awareness/)).toBeVisible();
    const verifyLink = mine.getByRole('link', { name: /^Verification page: Security Awareness, OMAR FARUK/ });
    const href = await verifyLink.getAttribute('href');
    expect(href).toMatch(/^\/verify\//);

    // The public check works without signing in.
    const visitor = await page.context().browser()!.newPage();
    await visitor.clock.setFixedTime(new Date(FIXED_NOW));
    await visitor.goto(new URL(href!, page.url()).toString());
    await expect(visitor.getByText('Valid certificate')).toBeVisible();
    await expect(visitor.getByText('OMAR FARUK')).toBeVisible();
    await visitor.close();
  });

  test('flashcards: learning the cards to the needed number passes the course', async ({ page }) => {
    test.setTimeout(180_000);
    await signIn(page, 'sofia');
    await openCourse(page, 'Sales Objection Terms');
    await expect(page.getByText(/0 of 20 cards learned \(16 needed\)/).first()).toBeVisible();

    const passed = page.locator('header').getByText('Passed', { exact: true });
    for (let session = 0; session < 12 && !(await passed.isVisible()); session++) {
      await page.getByRole('button', { name: /^(Continue|Start session)$/ }).click();
      const card = page.getByLabel(/^Card \d+ of \d+\. Press Space/);
      await expect(card).toBeVisible();
      for (let i = 0; i < 40 && (await card.isVisible()); i++) {
        const label = await card.getAttribute('aria-label');
        await card.focus();
        await page.keyboard.press('Space');
        // "1" only counts once the answer side shows; on a slow machine pressing it at once was lost.
        await expect(page.getByRole('button', { name: 'Knew it (1)' })).toBeEnabled();
        await page.keyboard.press('1');
        // The next card, or the end of the session.
        await expect(async () => {
          const done = await page.getByRole('heading', { name: 'Session done' }).isVisible();
          // The card can disappear between the two calls when the session ends: read with a short limit.
          const next = (await card.isVisible()) ? await card.getAttribute('aria-label', { timeout: 500 }).catch(() => null) : null;
          expect(done || next !== label).toBe(true);
        }).toPass({ timeout: 15_000 });
      }
      await expect(page.getByRole('heading', { name: 'Session done' })).toBeVisible();
      await page.getByRole('button', { name: 'Close' }).click();
    }
    await expect(passed).toBeVisible();
  });

  test('guided learning: later steps stay locked until the earlier ones are done', async ({ page }) => {
    await signIn(page, 'sofia');
    await openCourse(page, 'Product Pitch Mastery');

    const step = (n: number) => page.getByRole('button', { name: new RegExp(`^(Done|Open|Locked)? ?${n}\\. `) });
    await expect(step(1)).toBeEnabled();
    await expect(step(2)).toBeDisabled();
    await expect(step(2)).toHaveAccessibleDescription('Finish step 1 first');
    await expect(step(3)).toBeDisabled();
    await expect(step(4)).toBeDisabled();

    await page.getByRole('button', { name: 'Done reading' }).click();
    await expect(step(2)).toBeEnabled();
    await expect(page.getByText(/^Page 1 of \d+$/)).toBeVisible();
    await expect(step(3)).toBeDisabled();
    await expect(step(3)).toHaveAccessibleDescription('Finish step 2 first');
  });
});
