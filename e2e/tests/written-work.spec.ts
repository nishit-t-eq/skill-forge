import { expect, expectAccessibleInBothThemes, signIn, test } from './helpers';

/**
 * Written work (Content Studio Part 4b, ADR-025) on the demo data from `seed/demo-written.ts`:
 * Sofia Rossi's "Consultative Selling Exam" waits for Daniela Cruz to grade, and Nina Petrova's
 * "Data Handling Reflection" homework was returned for changes by Marcus Reid.
 */

test.describe('Written work (spec 6 and 7)', () => {
  test('the manager grades a Descriptive Exam on the review screen and the learner sees the points and feedback', async ({ page, browser, baseURL }) => {
    test.setTimeout(120_000);
    await signIn(page, 'manager.sales');
    await page.goto('/reviews');
    await page.getByRole('button', { name: 'To grade' }).click();
    // Sofia may also have a voided quiz in the queue (integrity tests); pick the exam's row.
    await page.getByRole('row').filter({ hasText: 'Consultative Selling Exam' }).getByRole('link', { name: 'SOFIA ROSSI' }).click();
    await expect(page.getByRole('heading', { name: 'SOFIA ROSSI: Consultative Selling Exam' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Written answers' })).toBeVisible();
    await expect(page.getByText('Model answer').first()).toBeVisible();
    await expectAccessibleInBothThemes(page);

    // Drafts are filled in; the grader confirms them with feedback.
    await page.getByLabel(/Feedback for SOFIA ROSSI/).fill('Clear and consultative. Tie the price to a number the customer gave you.');
    await page.getByRole('button', { name: 'Save grade' }).click();
    await expect(page.getByText('Grade saved.')).toBeVisible();
    await expect(page.getByRole('list', { name: 'Decisions and notes' })).toContainText('Graded');

    const sofia = await (await browser.newContext({ baseURL, viewport: { width: 1360, height: 900 }, timezoneId: 'UTC', locale: 'en-US' })).newPage();
    await signIn(sofia, 'sofia');
    await sofia.goto('/my-learning');
    await sofia.getByRole('link', { name: 'Consultative Selling Exam', exact: true }).first().click();
    await sofia.getByRole('list', { name: 'Your attempts' }).getByRole('link').first().click();
    await expect(sofia.getByRole('heading', { name: 'Grade' })).toBeVisible();
    await expect(sofia.getByText('Clear and consultative.')).toBeVisible();
    await expect(sofia.getByRole('row', { name: /Total/ })).toBeVisible();
    await expectAccessibleInBothThemes(sofia);
  });

  test('a returned homework starts the next attempt from the hand-in, and handing it in sends it to grade', async ({ page, browser, baseURL }) => {
    test.setTimeout(120_000);
    await signIn(page, 'nina');
    await page.goto('/my-learning');
    await page.getByRole('link', { name: 'Data Handling Reflection', exact: true }).first().click();
    await expect(page.getByRole('heading', { name: 'Homework' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Your attempts' })).toContainText('Returned for changes');

    await page.getByRole('list', { name: 'Your attempts' }).getByRole('link').first().click();
    await expect(page.getByRole('heading', { level: 1, name: 'Returned for changes' })).toBeVisible();
    await expect(page.getByText(/Then hand it in again/)).toBeVisible();
    await page.getByRole('link', { name: 'Back to the course' }).click();

    await page.getByRole('button', { name: 'Try again' }).click();
    const answer = page.getByLabel('Your answer');
    await expect(answer).toHaveValue(/I keep it in the CRM only\./);
    await expectAccessibleInBothThemes(page);
    await answer.press('End');
    await answer.pressSequentially(' Our data classes are confidential and internal. Only the sales team has access, granted by the CRM owner.');
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    await page.locator('input[type="file"]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Access list reviewed on Monday.\n') });
    await expect(page.getByRole('list', { name: 'Your files' })).toContainText('notes.txt');
    await page.getByRole('button', { name: 'Hand in' }).click();
    await expect(page.getByRole('heading', { name: 'Handed in' })).toBeVisible();

    const manager = await (await browser.newContext({ baseURL, viewport: { width: 1360, height: 900 }, timezoneId: 'UTC', locale: 'en-US' })).newPage();
    await signIn(manager, 'manager.eng');
    await manager.goto('/reviews');
    await manager.getByRole('button', { name: 'To grade' }).click();
    await manager.getByRole('link', { name: 'NINA PETROVA' }).click();
    await expect(manager.getByRole('heading', { name: 'Homework' })).toBeVisible();
    await expect(manager.getByRole('list', { name: 'Handed-in files' })).toContainText('notes.txt');
    await expect(manager.getByRole('button', { name: 'Return for changes' })).toBeVisible();
  });

  test('an author adds a written answer question with a rubric', async ({ page }) => {
    await signIn(page, 'lnd');
    await page.goto('/content/questions');
    await page.getByRole('button', { name: 'New question' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Type').selectOption('WRITTEN');
    await dialog.getByLabel('Question').fill('Explain how you would hand over an account to a colleague.');
    await dialog.getByLabel('Item 1').fill('Lists open deals');
    await expectAccessibleInBothThemes(page);
    await dialog.getByRole('button', { name: 'Save question' }).click();
    await expect(page.getByText('Question added.')).toBeVisible();
    await expect(page.getByRole('row', { name: /Explain how you would hand over an account/ })).toContainText('Written answer');
  });
});
