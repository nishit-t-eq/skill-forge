import { expect, test } from '@playwright/test';
import { DEMO_WEEK, signIn } from './helpers';

test.describe('Weekly Matrix (spec 17.4 #2 and #3)', () => {
  test('renders the demo week with stacks, managers, models and blocks; the theme switch works', async ({ page }) => {
    await signIn(page, 'manager.eng');
    await page.goto(DEMO_WEEK);

    const grid = page.getByRole('table').first();
    await expect(grid.getByRole('rowheader', { name: /OMAR FARUK/ })).toBeVisible();
    const omar = grid.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /OMAR FARUK/ }) });
    await expect(omar).toContainText('Engineering');
    await expect(omar).toContainText('MARCUS REID');
    await expect(omar).toContainText(/bench/i);
    await expect(omar.getByRole('button', { name: 'Course details: Security Awareness' }).first()).toBeVisible();
    // A block opens the course details.
    await omar.getByRole('button', { name: 'Course details: Security Awareness' }).first().click();
    await expect(page.getByRole('dialog')).toContainText('Security Awareness');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();

    const ravi = grid.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /RAVI KUMAR SHAH/ }) });
    await expect(ravi).toContainText(/floating/i);
    const priya = grid.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /PRIYA MEHRA DESAI/ }) });
    await expect(priya).toContainText('Python Developers');
    await expect(priya).toContainText(/dedicated/i);
    // The manager sees only their own team.
    await expect(grid.getByRole('rowheader', { name: /SOFIA ROSSI/ })).toHaveCount(0);

    const html = page.locator('html');
    const toggle = page.getByRole('switch', { name: 'Dark theme' });
    const before = await toggle.getAttribute('aria-checked');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', before === 'true' ? 'false' : 'true');
    if (before === 'true') await expect(html).not.toHaveAttribute('data-theme', 'dark');
    else await expect(html).toHaveAttribute('data-theme', 'dark');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', before ?? 'false');
  });

  test('a manager assigns a bundle to a bench employee and the row shows the new blocks', async ({ page }) => {
    await signIn(page, 'manager.eng');
    await page.goto(DEMO_WEEK);
    const nina = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /NINA PETROVA/ }) });
    await expect(nina.getByRole('button', { name: /^Course details: Responsible AI Tool Usage/ })).toHaveCount(0);

    await page.getByRole('button', { name: 'Assign a bundle to NINA PETROVA' }).click();
    const drawer = page.getByRole('dialog');
    await expect(drawer.getByRole('checkbox', { name: /NINA PETROVA/ })).toBeChecked();
    const bundle = drawer.getByLabel('Bundle');
    await expect(bundle.locator('option', { hasText: 'AI-TOOL-USAGE' })).toHaveCount(1);
    await bundle.selectOption({ label: 'AI-TOOL-USAGE · AI Tools at Work' });
    await drawer.getByLabel('Start date').fill('2026-12-14');
    await drawer.getByLabel('Hours per day').fill('1');
    await drawer.getByRole('button', { name: 'Assign to 1 employee' }).click();
    await expect(drawer).toBeHidden();

    await expect(nina.getByRole('button', { name: 'Course details: Responsible AI Tool Usage' }).first()).toBeVisible();
  });
});
