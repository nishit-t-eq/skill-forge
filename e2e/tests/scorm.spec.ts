import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, signIn, test } from './helpers';

/** The starter package's questions and right answers, read from the template the demo course uses. */
function starterQuiz(): { text: string; options: string[]; correct: number }[] {
  const source = readFileSync(join(__dirname, '../../templates/scorm2004-starter/quiz-data.js'), 'utf8');
  const json = source.slice(source.indexOf('{'), source.lastIndexOf('}') + 1);
  return (JSON.parse(json) as { questions: { text: string; options: string[]; correct: number }[] }).questions;
}

test.describe('SCORM player (ADR-026)', () => {
  // The quiz takes seconds, under the company minimum time for a SCORM pass (10 minutes, ADR-029), so the
  // pass waits for the manager in the review queue.
  test('an employee finishes the Git Fundamentals SCORM course quickly and the pass waits for review', async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, 'omar');
    await page.goto('/my-learning');
    await page.getByRole('link', { name: 'Git Fundamentals', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Git Fundamentals' })).toBeVisible();

    await page.getByRole('button', { name: /^(Start|Resume)$/ }).click();
    const iframe = page.locator('iframe[title="Git Fundamentals"]');
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
    const frame = page.frameLocator('iframe[title="Git Fundamentals"]');

    for (const q of starterQuiz()) {
      await expect(frame.locator('legend')).toHaveText(q.text);
      await frame.getByLabel(q.options[q.correct]!, { exact: true }).check();
      const saved = page.waitForResponse((r) => r.url().includes('/commit') && r.request().method() === 'POST');
      await frame.getByRole('button', { name: /^(Next|Finish)$/ }).click();
      await saved;
    }
    await expect(frame.getByRole('heading', { name: 'Well done, you passed' })).toBeVisible();
    await expect(page.getByText(/Your result is being checked/)).toBeVisible();

    // The package frame cannot read the app's cookies or storage.
    const cookies = await iframe.evaluate((el: HTMLIFrameElement) => {
      try {
        return el.contentDocument?.cookie ?? 'blocked';
      } catch {
        return 'blocked';
      }
    });
    expect(cookies).toBe('blocked');

    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('Being checked, 100%')).toBeVisible();
    await expect(page.getByText(/Your result is being checked\. You finished faster than usual/)).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Start|Resume|Review)$/ })).toHaveCount(0);
  });

  test('an author sees plain-English reasons when a ZIP is not a SCORM package', async ({ page }) => {
    await signIn(page, 'lnd');
    await page.goto('/content/courses');
    await page.getByRole('link', { name: 'Git Fundamentals', exact: true }).click();
    await page.getByRole('tab', { name: 'Package' }).click();
    await expect(page.getByText('index.html', { exact: true })).toBeVisible();
    await page.getByLabel('SCORM package (.zip)').setInputFiles({
      name: 'broken.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('this is not a zip archive'),
    });
    await expect(page.getByRole('alert')).toContainText('This package cannot be used');
    await expect(page.getByRole('alert')).toContainText('is not a ZIP file');
  });
});
