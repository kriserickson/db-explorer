import { expect, test } from '@playwright/test';

test('Help searches offline and Updates checks once per opening', async ({ page }) => {
  let checks = 0;
  await page.route('https://api.github.com/repos/kriserickson/db-explorer/releases/latest', (route) => {
    checks++;
    return route.fulfill({ json: { tag_name: 'v99.0.0', body: 'Sample release' } });
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Check Updates', exact: true })).toBeVisible();
  await page.keyboard.press('F1');
  const help = page.getByRole('dialog', { name: 'DB Explorer Help' });
  await expect(help.getByRole('heading', { name: 'Run your first query' })).toBeVisible();
  await expect(help.locator('iframe')).toHaveCount(0);
  const search = help.getByRole('searchbox');
  await search.fill('rollback');
  await expect(help.getByRole('heading', { name: 'Transactions', exact: true })).toBeVisible();
  await search.fill('xyzzy');
  await help.getByText('Show all topics').click();
  await help.getByRole('button', { name: 'Keyboard shortcuts' }).click();
  await expect(help.getByText('F1', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(help).toHaveCount(0);
  expect(checks).toBe(0);

  for (const count of [1, 2]) {
    await page.getByRole('button', { name: 'Check Updates', exact: true }).click();
    const updates = page.getByRole('dialog', { name: 'DB Explorer Updates' });
    await expect(updates.getByRole('searchbox')).toHaveCount(0);
    const frame = updates.frameLocator('iframe');
    await expect(frame.getByText('Update available: v99.0.0')).toBeVisible();
    expect(checks).toBe(count);
    await frame.getByRole('button', { name: 'View Releases' }).press('Escape');
    await expect(updates).toHaveCount(0);
  }
});
