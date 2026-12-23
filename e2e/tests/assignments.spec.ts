import { apiToken, expect, expectAccessibleInBothThemes, signIn, test } from './helpers';

/** The Assignments page (ADR-030 item 3): a manager cancels a wrong assignment with a reason. */
test.describe('Assignments page', () => {
  test('a manager finds an assignment and cancels it with a reason', async ({ page, request }) => {
    // A fresh assignment far after the demo week, so other specs do not see it.
    const token = await apiToken(request, 'manager.eng');
    const auth = { Authorization: `Bearer ${token}` };
    const bundles = (await (await request.get('/api/v1/bundles', { headers: auth })).json()) as { id: string; title: string }[];
    const people = (await (await request.get('/api/v1/users?q=nina', { headers: auth })).json()) as { id: string }[];
    const bundle = bundles.find((b) => b.title.startsWith('AI-TOOL-USAGE'))!;
    const created = await request.post('/api/v1/assignments', {
      headers: auth,
      data: { assigneeIds: [people[0]!.id], bundleId: bundle.id, reason: 'CUSTOM', startDate: '2027-03-01', dueDate: '2027-03-31', hoursPerDay: 1 },
    });
    expect(created.ok(), await created.text()).toBe(true);

    await signIn(page, 'manager.eng');
    await page.goto('/bundles');
    await expect(page).toHaveURL(/\/assignments$/);
    await page.getByLabel('Due from').fill('2027-03-31');
    await page.getByLabel('Due to').fill('2027-03-31');
    const row = page.getByRole('row', { name: /NINA PETROVA.*AI-TOOL-USAGE/ });
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: /^Cancel for / }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Cancel this assignment?' });
    await expect(dialog.getByRole('button', { name: 'Cancel assignment' })).toBeDisabled();
    await dialog.getByLabel('Reason').fill('Assigned by mistake in the e2e test');
    await expectAccessibleInBothThemes(page);
    await dialog.getByRole('button', { name: 'Cancel assignment' }).click();
    await expect(dialog).toBeHidden();

    // Active is the default filter: show cancelled ones to see it with its reason.
    await page.getByLabel('Status').selectOption('CANCELLED');
    await expect(page.getByRole('row', { name: /NINA PETROVA.*AI-TOOL-USAGE/ })).toContainText('Reason: Assigned by mistake in the e2e test');
  });
});
