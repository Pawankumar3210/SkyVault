import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

test('key workspace pages have no detected axe violations', async ({ page }) => {
  test.setTimeout(120_000);
  const pages = [
    { path: '/', heading: /welcome to sky vault/i },
    { path: '/projects', heading: /projects/i },
    { path: '/vault', heading: /cloud vault/i },
    { path: '/archive', heading: /archive/i },
  ];
  for (const entry of pages) {
    await page.goto(entry.path);
    await expect(page.getByRole('heading', { name: entry.heading }).first()).toBeVisible();
    const results = await new AxeBuilder({ page }).include('#main-content').withTags(tags).analyze();
    expect(results.violations, `${entry.path}: ${results.violations.map((violation) => violation.id).join(', ')}`).toEqual([]);
  }
});

test('work and detail tabs expose correct tab and panel relationships', async ({ page }) => {
  await page.goto('/projects');
  const tabs = page.locator('.view-switch [role="tab"]');
  await expect(tabs).toHaveCount(4);
  for (const tab of await tabs.all()) {
    const id = await tab.getAttribute('id');
    const controls = await tab.getAttribute('aria-controls');
    expect(id).toBeTruthy();
    expect(controls).toBe(id?.replace('-tab', '-panel'));
    await expect(page.locator(`#${controls}`)).toHaveAttribute('role', 'tabpanel');
  }

  await page.goto('/projects');
  await page.locator('.data-row .name-cell').first().click();
  await expect(page.locator('.detail-tabs [role="tab"]')).toHaveCount(6);
  for (const tab of await page.locator('.detail-tabs [role="tab"]').all()) {
    const controls = await tab.getAttribute('aria-controls');
    expect(controls).toBeTruthy();
    await expect(page.locator(`#${controls}`)).toHaveAttribute('aria-labelledby', await tab.getAttribute('id') ?? '');
  }
});
