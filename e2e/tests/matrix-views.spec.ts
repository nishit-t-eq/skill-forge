import { DEMO_WEEK, expect, expectAccessibleInBothThemes, signIn, test } from './helpers';

/** The Month view, the per-person overview and the actions on a training block (ADR-035). Changes no data. */
test.describe('Weekly Matrix: month, overview and actions', () => {
  test('the Month view shows work and learning by week, filters by bundle and opens a week', async ({ page }) => {
    await signIn(page, 'manager.eng');
    await page.goto(DEMO_WEEK);
    await page.getByRole('group', { name: 'View' }).getByRole('button', { name: 'Month' }).click();
    await expect(page).toHaveURL(/view=month/);
    const grid = page.getByRole('table', { name: 'Work and learning per employee and week' });
    const ravi = grid.getByRole('row', { name: /RAVI KUMAR SHAH/ });
    await expect(ravi).toContainText('Northwind Portal');
    await expect(grid.getByRole('rowheader', { name: /PRIYA MEHRA DESAI/ })).toBeVisible();
    // The demo has no resource tracker, and the page says so.
    await expect(page.getByText(/resource tracker is not connected/)).toBeVisible();
    await expectAccessibleInBothThemes(page);

    const filter = page.getByRole('combobox', { name: 'Course or bundle' });
    await filter.click();
    await filter.fill('security aw');
    await expectAccessibleInBothThemes(page);
    await filter.click();
    await filter.fill('security aw');
    await page.getByRole('option', { name: 'Security Awareness', exact: true }).click();
    await expect(page).toHaveURL(/course=/);
    await expect(grid.getByRole('rowheader', { name: /OMAR FARUK/ })).toBeVisible();

    await grid.getByRole('row', { name: /OMAR FARUK/ }).getByRole('button', { name: /open the week Dec 14/ }).click();
    await expect(page).not.toHaveURL(/view=month/);
    await expect(page.getByText('Dec 14 – Dec 18, 2026')).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/view=month/);
  });

  test('the Month view works on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, 'manager.eng');
    await page.goto('/matrix?view=month');
    await expect(page.getByRole('article', { name: 'OMAR FARUK' })).toContainText('Training 20h');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expectAccessibleInBothThemes(page);
  });

  test('a person’s name opens their work and learning together', async ({ page }) => {
    await signIn(page, 'manager.eng');
    await page.goto(DEMO_WEEK);
    await page.getByRole('button', { name: 'Overview of RAVI KUMAR SHAH' }).click();
    const dialog = page.getByRole('dialog', { name: 'RAVI KUMAR SHAH' });
    await expect(dialog.getByRole('region', { name: 'Projects' })).toContainText('Northwind Portal');
    await expect(dialog.getByRole('region', { name: 'Training', exact: true })).toBeVisible();
    await expect(dialog.getByRole('region', { name: 'Hours by week' }).getByRole('row')).toHaveCount(10);
    await expect(dialog).toContainText('Work is read only here');
    await expectAccessibleInBothThemes(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('a training block offers the actions its viewer may take', async ({ page }) => {
    await signIn(page, 'manager.eng');
    await page.goto(DEMO_WEEK);
    const open = async () => {
      await page.getByRole('row', { name: /OMAR FARUK/ }).getByRole('button', { name: 'Course details: Security Awareness' }).first().click();
      const details = page.getByRole('dialog', { name: 'Security Awareness' });
      await expect(details.getByRole('region', { name: 'Assignment' })).toBeVisible();
      return details;
    };
    const details = await open();
    await expect(details.getByRole('button', { name: 'Reassign' })).toBeVisible();
    // Only L&D marks training complete.
    await expect(details.getByRole('button', { name: 'Mark complete' })).toHaveCount(0);
    await expectAccessibleInBothThemes(page);
    await details.getByRole('button', { name: 'Schedule hours' }).click();
    await expect(page.getByRole('dialog', { name: /^Schedule hours/ })).toBeVisible();
    await expectAccessibleInBothThemes(page);
    await page.keyboard.press('Escape');
    await expect(details).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('L&D can mark complete from a block; an auditor sees no actions', async ({ page }) => {
    for (const who of ['lnd', 'auditor']) {
      await page.context().clearCookies();
      await signIn(page, who);
      await page.goto(DEMO_WEEK);
      await page.getByRole('row', { name: /OMAR FARUK/ }).getByRole('button', { name: 'Course details: Security Awareness' }).first().click();
      const details = page.getByRole('dialog', { name: 'Security Awareness' });
      await expect(details.getByRole('region', { name: 'Assignment' })).toBeVisible();
      const complete = details.getByRole('button', { name: 'Mark complete' });
      if (who === 'auditor') {
        await expect(complete).toHaveCount(0);
        await expect(details.getByRole('button', { name: 'Reassign' })).toHaveCount(0);
        continue;
      }
      await complete.click();
      await expect(page.getByRole('alertdialog', { name: 'Mark this assignment complete?' })).toBeVisible();
      await expectAccessibleInBothThemes(page);
      await page.keyboard.press('Escape');
      await expect(details).toBeVisible();
    }
  });
});
