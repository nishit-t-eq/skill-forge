import { readFile } from 'node:fs/promises';
import { apiToken, email, expect, expectNoSeriousA11yViolations, signIn, test } from './helpers';

test.describe('Reports (spec 17.4 #13)', () => {
  test('the preview shows rows and the CSV download has the header row', async ({ page }) => {
    await signIn(page, 'lnd');
    await page.goto('/reports');
    await expect(page.getByRole('tab', { name: 'Employee progress' })).toHaveAttribute('aria-selected', 'true');
    const panel = page.getByRole('tabpanel');
    const table = panel.getByRole('table');
    await expect(table.getByRole('rowheader').first()).toBeVisible();
    expect(await table.getByRole('rowheader').count()).toBeGreaterThan(0);
    const headers = (await table.getByRole('columnheader').allTextContents()).map((h) => h.trim());
    expect(headers.length).toBeGreaterThan(3);

    const [download] = await Promise.all([page.waitForEvent('download'), panel.getByRole('button', { name: 'Download CSV' }).click()]);
    expect(download.suggestedFilename()).toMatch(/^employee-progress.*\.csv$/);
    const csv = (await readFile(await download.path(), 'utf8')).replace(/^\uFEFF/, '');
    const [headerRow, firstRow] = csv.split(/\r?\n/);
    expect(headerRow).toContain(headers[0]);
    expect(headerRow).toContain(headers[1]);
    expect(firstRow?.length ?? 0).toBeGreaterThan(0);
  });
});

test.describe('Data retention (spec 17.4 #14)', () => {
  test('the dry run shows counts, and a wrong confirmation phrase is refused', async ({ page, request }) => {
    await signIn(page, 'admin');
    await page.goto('/integrations');
    await page.getByLabel('Records').selectOption({ label: 'Audit log' });
    await page.getByLabel('Age').selectOption({ index: 0 });
    await page.getByRole('button', { name: 'Preview' }).click();
    const preview = page.getByRole('region', { name: 'Preview' });
    await expect(preview.getByText('Rows that would be deleted')).toBeVisible();
    await expect(preview.getByText(/Older than/)).toBeVisible();
    await expect(preview.getByText('Rough size')).toBeVisible();

    // The purge itself is not run here. Its first check is the typed phrase, made before the password and
    // before anything is queued, so a wrong phrase is refused whatever else is sent.
    const token = await apiToken(request, 'admin');
    const auth = { Authorization: `Bearer ${token}` };
    const dry = await request.post('/api/v1/retention/preview', { headers: auth, data: { dataClass: 'audit_logs', window: '5y' } });
    expect(dry.ok(), await dry.text()).toBe(true);
    const { phrase, cutoffDate } = (await dry.json()) as { phrase: string; cutoffDate: string };
    expect(phrase).toMatch(/^PURGE /);
    const res = await request.post('/api/v1/retention/purge', {
      headers: auth,
      data: { dataClass: 'audit_logs', window: '5y', cutoffDate, phrase: 'PURGE EVERYTHING', acknowledged: true, password: 'not-the-password', archive: true },
    });
    expect(res.status()).toBe(422);
    expect(await res.text()).toContain(phrase);
    const jobs = await request.get('/api/v1/retention', { headers: auth });
    expect(((await jobs.json()) as { jobs: unknown[] }).jobs).toEqual([]);
  });
});

test.describe('Sign-in', () => {
  test('a wrong password shows the error', async ({ page }) => {
    await page.goto('/login');
    const form = page.getByRole('form', { name: 'Sign in with email and password' });
    // auditor@ has no password, so this attempt cannot lock a shared account.
    await form.getByLabel('Work email').fill(email('auditor'));
    await form.getByLabel('Password').fill('this-is-not-the-password');
    await form.getByRole('button', { name: 'Sign in' }).click();
    await expect(form.getByRole('alert')).toHaveText('The email or password is wrong.');
    await expect(page).toHaveURL(/\/login$/);
  });
});

test.describe('People (ADR-030)', () => {
  test('add a person, make them a Manager, then deactivate them', async ({ page }) => {
    const stamp = Date.now().toString(36);
    const name = `E2E PERSON ${stamp.toUpperCase()}`;
    await signIn(page, 'lnd');
    await page.goto('/people');
    await expect(page.getByRole('table')).toBeVisible();

    await page.getByRole('button', { name: 'Add person' }).click();
    const add = page.getByRole('dialog', { name: 'Add a person' });
    await add.getByLabel('Full name').fill(name);
    await add.getByLabel('Work email').fill(email(`e2e.person.${stamp}`));
    await add.getByLabel('Department').selectOption({ label: 'Engineering' });
    // An L&D Admin cannot give the Super Admin role.
    await expect(add.getByRole('checkbox', { name: /Super Admin/ })).toBeDisabled();
    await add.getByRole('button', { name: 'Add person' }).click();
    const added = page.getByRole('dialog', { name: 'Person added' });
    await expect(added.getByTestId('temporary-password')).not.toBeEmpty();
    await expectNoSeriousA11yViolations(page);
    await added.getByRole('button', { name: 'Open their details' }).click();

    const panel = page.getByRole('dialog', { name });
    await panel.getByRole('checkbox', { name: /^Manager/ }).check();
    await panel.getByRole('button', { name: 'Save roles' }).click();
    await expect(page.getByText(`${name}: Manager, Employee.`)).toBeVisible();

    await panel.getByRole('button', { name: `Deactivate ${name}` }).click();
    const confirm = page.getByRole('alertdialog', { name: `Deactivate ${name}?` });
    await expect(confirm.getByText(/signed out everywhere at once/)).toBeVisible();
    await confirm.getByRole('button', { name: 'Deactivate' }).click();
    await expect(page.getByText(`${name} is deactivated.`)).toBeVisible();
    await expect(panel.getByRole('button', { name: `Reactivate ${name}` })).toBeVisible();
    await panel.getByRole('button', { name: 'Close' }).click();

    await page.getByLabel('Status').selectOption({ label: 'Deactivated' });
    await expect(page.getByRole('rowheader', { name: new RegExp(name) })).toBeVisible();
  });
});
