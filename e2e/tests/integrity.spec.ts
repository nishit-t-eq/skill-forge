import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { SECURITY_QUESTIONS } from '../../apps/api/src/seed/demo-tests';
import { FIXED_NOW } from '../env';
import { apiToken, expect, expectAccessibleInBothThemes, signIn, test } from './helpers';

/**
 * Exam integrity and the review queue (Content Studio Part 4a, ADR-024), on the demo proctored quiz
 * "Data Protection Exam". Each test assigns it to a person who does not have it yet.
 */

const RIGHT_ANSWERS = new Map(SECURITY_QUESTIONS.map((q) => [q.prompt, q.options.filter((o) => o.isCorrect).map((o) => o.text)]));
const COURSE = 'Data Protection Exam';

/** Assigns the demo proctored exam to `who` as their manager, through the API. */
async function assignExam(request: APIRequestContext, manager: string, fullName: string): Promise<void> {
  const auth = { Authorization: `Bearer ${await apiToken(request, manager)}` };
  const bundles = (await (await request.get('/api/v1/bundles', { headers: auth })).json()) as { id: string; title: string }[];
  const bundle = bundles.find((b) => b.title.includes(COURSE));
  expect(bundle, 'the demo bundle of the proctored exam').toBeTruthy();
  const people = (await (await request.get('/api/v1/users', { headers: auth, params: { q: fullName.split(' ')[0]! } })).json()) as { id: string; fullName: string }[];
  const person = people.find((p) => p.fullName === fullName);
  expect(person, fullName).toBeTruthy();
  const res = await request.post('/api/v1/assignments', {
    headers: auth,
    data: { assigneeIds: [person!.id], bundleId: bundle!.id, reason: 'MANDATORY', startDate: '2026-12-16', hoursPerDay: 1 },
  });
  expect(res.ok(), await res.text()).toBe(true);
}

/** From My Learning to the running exam, through the check screen. */
async function startExam(page: Page, checkA11y = false): Promise<void> {
  await page.goto('/my-learning');
  await page.getByRole('link', { name: COURSE, exact: true }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: COURSE })).toBeVisible();
  await page.getByRole('button', { name: 'Start the exam' }).click();
  await expect(page.getByRole('heading', { name: `Before you start: ${COURSE}` })).toBeVisible();
  await expect(page.getByText('Desktop or laptop computer')).toBeVisible();
  if (checkA11y) await expectAccessibleInBothThemes(page);
  const start = page.getByRole('button', { name: 'Start the exam' });
  await expect(start).toBeDisabled();
  await page.getByLabel('I understand and agree to the assessment rules').check();
  await start.click();
  await expect(page.getByRole('form', { name: 'Proctored exam' })).toBeVisible();
  // Headless browsers may refuse full screen: the exam then goes on without it.
  const enter = page.getByRole('button', { name: 'Enter full screen' });
  if (await enter.isVisible()) await enter.click();
}

async function newSignedInPage(browser: Browser, baseURL: string, who: string): Promise<Page> {
  const page = await (await browser.newContext({ baseURL, viewport: { width: 1360, height: 900 }, timezoneId: 'UTC', locale: 'en-US' })).newPage();
  await page.clock.setFixedTime(new Date(FIXED_NOW));
  await signIn(page, who);
  return page;
}

test.describe('Exam integrity (spec 4 and 5)', () => {
  test('a proctored quiz with recorded focus losses goes to review; the manager approves and the certificate appears', async ({ page, request, browser, baseURL }) => {
    test.setTimeout(180_000);
    await assignExam(request, 'manager.eng', 'NINA PETROVA');
    // A page clock that moves only when the test says so, so each time away has its own time and length.
    await page.clock.install();
    await signIn(page, 'nina');
    await startExam(page, true);
    await expectAccessibleInBothThemes(page);

    // Four times away from the exam window, five seconds each: the third and fourth cost points (spec 6.3).
    for (let i = 0; i < 4; i++) {
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      await page.clock.runFor(5_000);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByRole('status').filter({ hasText: 'You left the exam window. This has been recorded.' })).toBeVisible();
      await page.clock.runFor(5_000);
    }

    // Answer every question correctly, a few real seconds apart (the server flags answers under 3 seconds).
    const list = page.getByRole('list', { name: 'Question list' });
    const questions = await list.getByRole('button').count();
    for (let i = 0; i < questions; i++) {
      const text = await page.locator('fieldset legend').first().innerText();
      const match = [...RIGHT_ANSWERS.entries()].find(([p]) => text.includes(p));
      expect(match, `no answer for: ${text}`).toBeTruthy();
      await page.waitForTimeout(3_300);
      for (const option of match![1]) await page.getByLabel(option, { exact: true }).check();
      await expect(page.getByRole('button', { name: `Question ${i + 1}, answered` })).toBeVisible();
      if (i < questions - 1) await page.getByRole('button', { name: 'Next', exact: true }).click();
    }
    await page.getByRole('button', { name: 'Review and submit' }).first().click();
    await page.getByRole('button', { name: 'Submit answers' }).click();
    await expect(page.getByRole('heading', { name: 'Under review' })).toBeVisible();
    await expect(page.getByText('Your manager will review this attempt. You will see your result once they have decided.')).toBeVisible();
    await expect(page.getByText(/integrity/i)).toHaveCount(0);

    // The manager reviews it.
    const manager = await newSignedInPage(browser, baseURL!, 'manager.eng');
    await manager.goto('/reviews');
    await expect(manager.getByRole('link', { name: /^Review, \d+ waiting$/ })).toBeVisible();
    const row = manager.getByRole('row', { name: /NINA PETROVA/ });
    await expect(row).toContainText(COURSE);
    await expect(row).toContainText('65');
    await expectAccessibleInBothThemes(manager);
    await row.getByRole('link', { name: 'NINA PETROVA' }).click();
    await expect(manager.getByRole('heading', { name: `NINA PETROVA: ${COURSE}` })).toBeVisible();
    await expect(manager.getByRole('row', { name: /Left the exam window 4 35/ })).toBeVisible();
    await expect(manager.getByText('The recorded history is complete and unchanged.')).toBeVisible();
    await expectAccessibleInBothThemes(manager);
    await manager.getByRole('radio', { name: /Approve pass/ }).check();
    await manager.getByLabel('Note (required)').fill('Nina says a colleague kept messaging her. Answers match her work.');
    await manager.getByRole('button', { name: 'Save decision' }).click();
    await expect(manager.getByText('Decision saved.')).toBeVisible();
    await expect(manager.getByRole('list', { name: 'Decisions and notes' })).toContainText('Approved pass');
    await manager.context().close();

    // Nina sees the pass and her certificate.
    await page.goto('/my-learning');
    await expect(page.getByRole('region', { name: 'My certificates' }).getByText(new RegExp(COURSE))).toBeVisible();
  });

  test('a second tab of the same exam is blocked, and the attempt is voided', async ({ page, request }) => {
    test.setTimeout(120_000);
    await assignExam(request, 'manager.sales', 'SOFIA ROSSI');
    await signIn(page, 'sofia');
    await startExam(page);
    const url = page.url();
    expect(url).toMatch(/\/attempts\//);

    const second = await page.context().newPage();
    await second.clock.setFixedTime(new Date(FIXED_NOW));
    await second.goto(url);
    await expect(second.getByRole('heading', { name: 'This exam is open in another tab or browser' })).toBeVisible();
    await expect(second.getByRole('form', { name: 'Proctored exam' })).toHaveCount(0);
    // "Continue here" is offered (ADR-029); cancelling it leaves the first tab in charge.
    await second.getByRole('button', { name: 'Continue here' }).click();
    await expect(second.getByRole('alertdialog', { name: 'Continue the exam in this browser?' })).toContainText('The other window will close.');
    await second.getByRole('button', { name: 'Cancel' }).click();
    await second.close();

    // The first tab goes on; at submit the second tab voids the attempt (spec 6.3: fatal).
    await expect(page.getByRole('form', { name: 'Proctored exam' })).toBeVisible();
    await page.getByRole('button', { name: 'Review and submit' }).first().click();
    await page.getByRole('button', { name: 'Submit answers' }).click();
    await expect(page.getByRole('heading', { name: 'Voided' })).toBeVisible();
  });

  test('Settings → Exam integrity is accessible in both themes', async ({ page }) => {
    await signIn(page, 'lnd');
    await page.goto('/settings/exam-integrity');
    await expect(page.getByRole('heading', { name: /^Rules in use: version \d+$/ })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Versions' })).toBeVisible();
    await expectAccessibleInBothThemes(page);
  });
});
